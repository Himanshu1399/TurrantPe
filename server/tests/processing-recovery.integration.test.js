import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { runner as migrate } from 'node-pg-migrate';
import { createApp } from '../src/app.js';
import { resetChaosState } from '../src/modules/dev/chaos.js';
import { recoverPendingPayments } from '../src/modules/payment/recovery.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

function resolveTestDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) {
    return process.env.TEST_DATABASE_URL;
  }
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = '/turrantpe_test';
  return url.toString();
}

const TEST_DB_URL = resolveTestDatabaseUrl();
const pool = new pg.Pool({ connectionString: TEST_DB_URL });

async function resetTestDb() {
  resetChaosState();
  await pool.query('DELETE FROM webhook_deliveries');
  await pool.query('DELETE FROM payment_requests');
  await pool.query('DELETE FROM payment_events');
  await pool.query('DELETE FROM ledger_entries');
  await pool.query('DELETE FROM payments');
  await pool.query("DELETE FROM accounts WHERE account_type <> 'SYSTEM'");
  await pool.query('DELETE FROM merchants');
  await pool.query('DELETE FROM users');
  await pool.query(
    `INSERT INTO accounts (account_type, vpa, balance_paise, status)
     VALUES
       ('SYSTEM', 'system@turrantpe', 0, 'ACTIVE'),
       ('SYSTEM', 'suspense@turrantpe', 0, 'ACTIVE')
     ON CONFLICT (vpa) DO UPDATE SET balance_paise = 0`
  );
}

async function signupAndFund(baseUrl, { fullName, phone, vpa, depositPaise = 0 }) {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName,
      phone,
      password: 'password123',
      pin: '1234',
      vpa,
    }),
  });
  assert.equal(res.status, 201);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const body = await res.json();

  if (depositPaise > 0) {
    const depRes = await fetch(`${baseUrl}/api/accounts/${body.account.id}/deposit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ amountPaise: depositPaise }),
    });
    assert.equal(depRes.status, 200);
  }

  return { ...body, cookie };
}

async function createMerchantAndRequest(baseUrl, owner, { orderId, amountPaise = 5000, webhookUrl = null }) {
  const mRes = await fetch(`${baseUrl}/api/merchants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ businessName: `Shop ${orderId}`, vpa: `${orderId.toLowerCase()}@turrantpe` }),
  });
  assert.equal(mRes.status, 201);
  const { merchant, account: merchantAccount } = await mRes.json();

  const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ webhookUrl }),
  });
  assert.equal(credRes.status, 200);
  const { credentials } = await credRes.json();

  const prRes = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
    body: JSON.stringify({ orderId, amountPaise, expiresInSeconds: 600 }),
  });
  assert.equal(prRes.status, 201);
  const { paymentRequest } = await prRes.json();

  return { merchant, merchantAccount, credentials, paymentRequest };
}

let server;
let baseUrl;

before(async () => {
  await migrate({
    databaseUrl: TEST_DB_URL,
    dir: MIGRATIONS_DIR,
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: () => {},
  });

  const app = createApp({ dbPool: pool, authRateLimitMax: 50 });
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await resetTestDb();
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

test('Recovery 1: Stale PROCESSING with no payment or only REVERSED payment resets to PENDING (or EXPIRED if past expiry)', async () => {
  const owner = await signupAndFund(baseUrl, { fullName: 'O1', phone: '9333333301', vpa: 'o1@turrantpe' });
  const buyer = await signupAndFund(baseUrl, { fullName: 'B1', phone: '9333333302', vpa: 'b1@turrantpe', depositPaise: 20000 });

  const { paymentRequest: prUnexpired } = await createMerchantAndRequest(baseUrl, owner, { orderId: 'ORD-P1' });
  const { paymentRequest: prExpired, merchantAccount: mAcc2 } = await createMerchantAndRequest(baseUrl, owner, { orderId: 'ORD-P2' });

  // Simulate stale PROCESSING with no payment (unexpired)
  await pool.query(
    "UPDATE payment_requests SET status = 'PROCESSING', updated_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
    [prUnexpired.id]
  );

  // Simulate stale PROCESSING with only a REVERSED payment AND past expiry
  await pool.query(
    `INSERT INTO payments (idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, status)
     VALUES ($1, $2, $3, $4, 5000, 'REVERSED')`,
    [`checkout:${prExpired.id}`, buyer.user.id, buyer.account.id, mAcc2.id]
  );
  await pool.query(
    "UPDATE payment_requests SET status = 'PROCESSING', updated_at = NOW() - INTERVAL '1 minute', expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
    [prExpired.id]
  );

  await recoverPendingPayments(pool, { staleAfterMs: 15000 });

  const r1 = await pool.query('SELECT status FROM payment_requests WHERE id = $1', [prUnexpired.id]);
  const r2 = await pool.query('SELECT status FROM payment_requests WHERE id = $1', [prExpired.id]);
  assert.equal(r1.rows[0].status, 'PENDING');
  assert.equal(r2.rows[0].status, 'EXPIRED');
});

test('Recovery 2: Stale PROCESSING with a SUCCESS payment is set to PAID and sends webhook', async () => {
  const webhookEvents = [];
  const whServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      webhookEvents.push(JSON.parse(raw));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((resolve) => whServer.listen(0, resolve));
  const webhookUrl = `http://127.0.0.1:${whServer.address().port}/webhook`;

  try {
    const owner = await signupAndFund(baseUrl, { fullName: 'O2', phone: '9333333303', vpa: 'o2@turrantpe' });
    const buyer = await signupAndFund(baseUrl, { fullName: 'B2', phone: '9333333304', vpa: 'b2@turrantpe', depositPaise: 20000 });
    const { paymentRequest, merchantAccount } = await createMerchantAndRequest(baseUrl, owner, {
      orderId: 'ORD-P3',
      webhookUrl,
    });

    const payRes = await pool.query(
      `INSERT INTO payments (idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, status)
       VALUES ($1, $2, $3, $4, 5000, 'SUCCESS')
       RETURNING id`,
      [`checkout:${paymentRequest.id}`, buyer.user.id, buyer.account.id, merchantAccount.id]
    );
    await pool.query(
      "UPDATE payment_requests SET status = 'PROCESSING', updated_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
      [paymentRequest.id]
    );

    await recoverPendingPayments(pool, { staleAfterMs: 15000 });

    const prAfter = await pool.query('SELECT status, payment_id FROM payment_requests WHERE id = $1', [paymentRequest.id]);
    assert.equal(prAfter.rows[0].status, 'PAID');
    assert.equal(prAfter.rows[0].payment_id, payRes.rows[0].id);
    assert.equal(webhookEvents.length, 1);
    assert.equal(webhookEvents[0].type, 'payment.succeeded');
  } finally {
    await new Promise((resolve) => whServer.close(resolve));
  }
});

test('Recovery 3: Fresh PROCESSING or PROCESSING with a PENDING payment is NOT released prematurely', async () => {
  const owner = await signupAndFund(baseUrl, { fullName: 'O3', phone: '9333333305', vpa: 'o3@turrantpe' });
  const buyer = await signupAndFund(baseUrl, { fullName: 'B3', phone: '9333333306', vpa: 'b3@turrantpe', depositPaise: 20000 });
  const { paymentRequest: prFresh } = await createMerchantAndRequest(baseUrl, owner, { orderId: 'ORD-FRESH' });
  const { paymentRequest: prWithPending, merchantAccount: mAcc } = await createMerchantAndRequest(baseUrl, owner, { orderId: 'ORD-PEND' });

  // Fresh PROCESSING (updated just now) must not be touched
  await pool.query("UPDATE payment_requests SET status = 'PROCESSING', updated_at = NOW() WHERE id = $1", [prFresh.id]);

  // Stale PROCESSING with a PENDING payment (created just now, so payment itself is not stale)
  await pool.query(
    `INSERT INTO payments (idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, status)
     VALUES ($1, $2, $3, $4, 5000, 'PENDING')`,
    [`checkout:${prWithPending.id}`, buyer.user.id, buyer.account.id, mAcc.id]
  );
  await pool.query(
    "UPDATE payment_requests SET status = 'PROCESSING', updated_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
    [prWithPending.id]
  );

  await recoverPendingPayments(pool, { staleAfterMs: 15000 });

  const rFresh = await pool.query('SELECT status FROM payment_requests WHERE id = $1', [prFresh.id]);
  const rPend = await pool.query('SELECT status FROM payment_requests WHERE id = $1', [prWithPending.id]);
  assert.equal(rFresh.rows[0].status, 'PROCESSING');
  assert.equal(rPend.rows[0].status, 'PROCESSING');
});

test('Recovery 4: Succeeded refund that was never marked REFUNDED is updated to REFUNDED and sends webhook', async () => {
  const webhookEvents = [];
  const whServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      webhookEvents.push(JSON.parse(raw));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((resolve) => whServer.listen(0, resolve));
  const webhookUrl = `http://127.0.0.1:${whServer.address().port}/webhook`;

  try {
    const owner = await signupAndFund(baseUrl, { fullName: 'O4', phone: '9333333307', vpa: 'o4@turrantpe' });
    const buyer = await signupAndFund(baseUrl, { fullName: 'B4', phone: '9333333308', vpa: 'b4@turrantpe', depositPaise: 20000 });
    const { paymentRequest, merchantAccount } = await createMerchantAndRequest(baseUrl, owner, {
      orderId: 'ORD-REF-1',
      webhookUrl,
    });

    const origPay = await pool.query(
      `INSERT INTO payments (idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, status)
       VALUES ($1, $2, $3, $4, 5000, 'SUCCESS')
       RETURNING id`,
      [`checkout:${paymentRequest.id}`, buyer.user.id, buyer.account.id, merchantAccount.id]
    );
    await pool.query(
      "UPDATE payment_requests SET status = 'PAID', payment_id = $1 WHERE id = $2",
      [origPay.rows[0].id, paymentRequest.id]
    );

    // Refund payment succeeded, but payment_request was never updated to REFUNDED
    const refundPay = await pool.query(
      `INSERT INTO payments (idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, status)
       VALUES ($1, $2, $3, $4, 5000, 'SUCCESS')
       RETURNING id`,
      [`refund:${paymentRequest.id}`, owner.user.id, merchantAccount.id, buyer.account.id]
    );

    await recoverPendingPayments(pool, { staleAfterMs: 15000 });

    const prAfter = await pool.query(
      'SELECT status, refund_payment_id FROM payment_requests WHERE id = $1',
      [paymentRequest.id]
    );
    assert.equal(prAfter.rows[0].status, 'REFUNDED');
    assert.equal(prAfter.rows[0].refund_payment_id, refundPay.rows[0].id);
    assert.equal(webhookEvents.length, 1);
    assert.equal(webhookEvents[0].type, 'payment.refunded');
  } finally {
    await new Promise((resolve) => whServer.close(resolve));
  }
});
