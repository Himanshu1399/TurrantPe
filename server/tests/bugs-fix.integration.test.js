import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { runner as migrate } from 'node-pg-migrate';
import { createApp } from '../src/app.js';
import { resetChaosState, setChaosState } from '../src/modules/dev/chaos.js';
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

  const app = createApp({ dbPool: pool, enableChaos: true, authRateLimitMax: 50 });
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

test('Bug 1: Idempotency keys are scoped per user, mismatch returns 409, and reserved prefixes are blocked', async () => {
  const userA = await signupAndFund(baseUrl, {
    fullName: 'User A',
    phone: '9555555501',
    vpa: 'ua@turrantpe',
    depositPaise: 50000,
  });
  const userB = await signupAndFund(baseUrl, {
    fullName: 'User B',
    phone: '9555555502',
    vpa: 'ub@turrantpe',
    depositPaise: 50000,
  });
  const receiver = await signupAndFund(baseUrl, {
    fullName: 'Receiver',
    phone: '9555555503',
    vpa: 'rc@turrantpe',
  });

  // Reserved prefixes checkout: and refund: must be rejected
  for (const reserved of ['checkout:123', 'refund:456']) {
    const res = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({
        idempotencyKey: reserved,
        toVpa: receiver.account.vpa,
        amountPaise: 1000,
        pin: '1234',
      }),
    });
    assert.equal(res.status, 400);
  }

  // User A pays with key "shared-key"
  const pA = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
    body: JSON.stringify({
      idempotencyKey: 'shared-key',
      toVpa: receiver.account.vpa,
      amountPaise: 2000,
      pin: '1234',
    }),
  });
  assert.equal(pA.status, 201);

  // User B can ALSO use "shared-key" (scoped to User B, not global)
  const pB = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: userB.cookie },
    body: JSON.stringify({
      idempotencyKey: 'shared-key',
      toVpa: receiver.account.vpa,
      amountPaise: 3000,
      pin: '1234',
    }),
  });
  assert.equal(pB.status, 201);

  // User A replaying "shared-key" with different amount must return 409
  const mismatch = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
    body: JSON.stringify({
      idempotencyKey: 'shared-key',
      toVpa: receiver.account.vpa,
      amountPaise: 9999,
      pin: '1234',
    }),
  });
  assert.equal(mismatch.status, 409);
});

test('Bug 2: Request stays PENDING after REVERSED checkout attempt and allows safe retry', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'Owner',
    phone: '9555555504',
    vpa: 'own@turrantpe',
  });
  const customer = await signupAndFund(baseUrl, {
    fullName: 'Customer',
    phone: '9555555505',
    vpa: 'cus@turrantpe',
    depositPaise: 20000,
  });

  const mRes = await fetch(`${baseUrl}/api/merchants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ businessName: 'Retry Shop', vpa: 'retryshop@turrantpe' }),
  });
  const { merchant } = await mRes.json();

  const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({}),
  });
  const { credentials } = await credRes.json();

  const prRes = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
    body: JSON.stringify({ orderId: 'ORD-RETRY-1', amountPaise: 5000, expiresInSeconds: 600 }),
  });
  const { paymentRequest } = await prRes.json();

  // Attempt 1 fails in Credit Bank and reverses
  setChaosState({ creditBankFails: true });
  const failApprove = await fetch(`${baseUrl}/api/checkout/${paymentRequest.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ pin: '1234' }),
  });
  assert.equal(failApprove.status, 502);

  // Payment request must still be PENDING (not PAID)
  const statusAfterFail = await fetch(`${baseUrl}/api/merchant/payment-requests/ORD-RETRY-1`, {
    headers: { 'x-api-key': credentials.apiKey },
  });
  assert.equal((await statusAfterFail.json()).paymentRequest.status, 'PENDING');

  // Attempt 2 succeeds after Credit Bank recovers
  setChaosState({ creditBankFails: false });
  const okApprove = await fetch(`${baseUrl}/api/checkout/${paymentRequest.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ pin: '1234' }),
  });
  assert.equal(okApprove.status, 200);
  const okBody = await okApprove.json();
  assert.equal(okBody.paymentRequest.status, 'PAID');
  assert.equal(okBody.payment.status, 'SUCCESS');
});

test('Bug 3: Recovery job updates payment_request to PAID and sends webhook when resolving PENDING payment', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'Owner 2',
    phone: '9555555506',
    vpa: 'own2@turrantpe',
  });
  const customer = await signupAndFund(baseUrl, {
    fullName: 'Customer 2',
    phone: '9555555507',
    vpa: 'cus2@turrantpe',
    depositPaise: 20000,
  });

  const webhookPayloads = [];
  const whServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      webhookPayloads.push(JSON.parse(raw));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((resolve) => whServer.listen(0, resolve));
  const webhookUrl = `http://127.0.0.1:${whServer.address().port}/webhook`;

  try {
    const mRes = await fetch(`${baseUrl}/api/merchants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ businessName: 'Recover Shop', vpa: 'recovershop@turrantpe' }),
    });
    const { merchant } = await mRes.json();

    const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ webhookUrl }),
    });
    const { credentials } = await credRes.json();

    const prRes = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
      body: JSON.stringify({ orderId: 'ORD-REC-1', amountPaise: 8000, expiresInSeconds: 600 }),
    });
    const { paymentRequest } = await prRes.json();

    // Simulate a server crash right after Step 1 during checkout
    const appWithStop = createApp({
      dbPool: pool,
      enableChaos: true,
      authRateLimitMax: 50,
      onStopAfterDebit: async () => {},
    });
    const stopServer = appWithStop.listen(0);
    const stopUrl = `http://127.0.0.1:${stopServer.address().port}`;
    setChaosState({ stopAfterDebit: true });

    try {
      await fetch(`${stopUrl}/api/checkout/${paymentRequest.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
        body: JSON.stringify({ pin: '1234' }),
      });
    } finally {
      await new Promise((resolve) => stopServer.close(resolve));
    }

    // Run recovery job
    const rec = await recoverPendingPayments(pool, { staleAfterMs: 0 });
    assert.equal(rec.settled, 1);

    // payment_request must now be PAID and webhook must have been delivered
    const statusRes = await fetch(`${baseUrl}/api/merchant/payment-requests/ORD-REC-1`, {
      headers: { 'x-api-key': credentials.apiKey },
    });
    const statusBody = await statusRes.json();
    assert.equal(statusBody.paymentRequest.status, 'PAID');
    assert.ok(statusBody.paymentRequest.payment_id);

    assert.equal(webhookPayloads.length, 1);
    assert.equal(webhookPayloads[0].type, 'payment.succeeded');
    assert.equal(webhookPayloads[0].data.orderId, 'ORD-REC-1');
  } finally {
    await new Promise((resolve) => whServer.close(resolve));
  }
});

test('Bug 4: Concurrent approvals by two different buyers on the same checkout only charge one buyer and pay merchant once', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'Owner 4',
    phone: '9555555508',
    vpa: 'own4@turrantpe',
  });
  const buyer1 = await signupAndFund(baseUrl, {
    fullName: 'Buyer 1',
    phone: '9555555509',
    vpa: 'buy1@turrantpe',
    depositPaise: 20000,
  });
  const buyer2 = await signupAndFund(baseUrl, {
    fullName: 'Buyer 2',
    phone: '9555555510',
    vpa: 'buy2@turrantpe',
    depositPaise: 20000,
  });

  const mRes = await fetch(`${baseUrl}/api/merchants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ businessName: 'Concurrent Shop', vpa: 'concshop@turrantpe' }),
  });
  const { merchant, account: merchantAccount } = await mRes.json();

  const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({}),
  });
  const { credentials } = await credRes.json();

  const prRes = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
    body: JSON.stringify({ orderId: 'ORD-CONC-BUYERS', amountPaise: 5000, expiresInSeconds: 600 }),
  });
  const { paymentRequest } = await prRes.json();

  // Both buyers approve the exact same checkout simultaneously
  const [r1, r2] = await Promise.all([
    fetch(`${baseUrl}/api/checkout/${paymentRequest.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: buyer1.cookie },
      body: JSON.stringify({ pin: '1234' }),
    }),
    fetch(`${baseUrl}/api/checkout/${paymentRequest.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: buyer2.cookie },
      body: JSON.stringify({ pin: '1234' }),
    }),
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 409]);

  const b1Bal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [buyer1.account.id]);
  const b2Bal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [buyer2.account.id]);
  const merchBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [merchantAccount.id]);

  // Exactly one buyer was debited 5000, the other still has 20000, and merchant received 5000 once
  const buyerBalances = [b1Bal.rows[0].balance_paise, b2Bal.rows[0].balance_paise].sort();
  assert.deepEqual(buyerBalances, ['15000', '20000']);
  assert.equal(merchBal.rows[0].balance_paise, '5000');
});
