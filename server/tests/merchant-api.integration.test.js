import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { runner as migrate } from 'node-pg-migrate';
import { createApp } from '../src/app.js';
import { signWebhookPayload } from '../src/modules/merchant/webhooks.js';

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

test('Merchant API 1: API key is shown once and stored hashed; one request per orderId', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'Shop Owner',
    phone: '9666666601',
    vpa: 'owner@turrantpe',
  });

  const mRes = await fetch(`${baseUrl}/api/merchants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ businessName: 'Demo Shop', vpa: 'demoshop@turrantpe' }),
  });
  assert.equal(mRes.status, 201);
  const { merchant } = await mRes.json();

  const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ webhookUrl: 'http://127.0.0.1:59999/webhook' }),
  });
  assert.equal(credRes.status, 200);
  const { credentials } = await credRes.json();
  assert.match(credentials.apiKey, /^tp_live_/);
  assert.match(credentials.webhookSecret, /^whsec_/);

  // Raw API key is NOT stored in DB
  const dbMerchant = await pool.query('SELECT api_key_hash FROM merchants WHERE id = $1', [merchant.id]);
  assert.notEqual(dbMerchant.rows[0].api_key_hash, credentials.apiKey);
  assert.equal(
    dbMerchant.rows[0].api_key_hash,
    crypto.createHash('sha256').update(credentials.apiKey).digest('hex')
  );

  // Create payment request
  const pr1 = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
    body: JSON.stringify({ orderId: 'ORD-100', amountPaise: 5000, expiresInSeconds: 600 }),
  });
  assert.equal(pr1.status, 201);

  // Duplicate orderId is rejected (one request per orderId)
  const prDup = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
    body: JSON.stringify({ orderId: 'ORD-100', amountPaise: 5000 }),
  });
  assert.equal(prDup.status, 409);
});

test('Merchant API 2: Checkout approval, signed webhook with retries, status check, and no double refunds', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'Owner',
    phone: '9666666602',
    vpa: 'owner2@turrantpe',
  });
  const customer = await signupAndFund(baseUrl, {
    fullName: 'Customer',
    phone: '9666666603',
    vpa: 'cust@turrantpe',
    depositPaise: 30000,
  });

  // Start a mock merchant webhook receiver that fails once (500) then succeeds (200)
  const receivedEvents = [];
  let attemptCount = 0;
  const webhookServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      attemptCount += 1;
      if (attemptCount === 1) {
        res.writeHead(500).end('temporary failure');
        return;
      }
      receivedEvents.push({
        eventId: req.headers['x-turrantpe-event-id'],
        timestamp: req.headers['x-turrantpe-timestamp'],
        signature: req.headers['x-turrantpe-signature'],
        raw,
      });
      res.writeHead(200).end('ok');
    });
  });

  await new Promise((resolve) => webhookServer.listen(0, resolve));
  const webhookUrl = `http://127.0.0.1:${webhookServer.address().port}/webhook`;

  try {
    const mRes = await fetch(`${baseUrl}/api/merchants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ businessName: 'Cafe', vpa: 'cafe@turrantpe' }),
    });
    const { merchant, account: merchantAccount } = await mRes.json();

    const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ webhookUrl }),
    });
    const { credentials } = await credRes.json();

    const prRes = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
      body: JSON.stringify({ orderId: 'ORD-200', amountPaise: 12000, expiresInSeconds: 600 }),
    });
    const { paymentRequest } = await prRes.json();

    // Customer approves checkout with 4-digit UPI PIN
    const approveRes = await fetch(`${baseUrl}/api/checkout/${paymentRequest.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
      body: JSON.stringify({ pin: '1234' }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    assert.equal(approveBody.paymentRequest.status, 'PAID');
    assert.equal(approveBody.webhookResult, undefined);

    // Wait for background webhook delivery to reach DELIVERED with 2 attempts
    let delivery = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const delRes = await pool.query(
        `SELECT status, attempts FROM webhook_deliveries WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [merchant.id]
      );
      if (delRes.rows[0]?.status === 'DELIVERED') {
        delivery = delRes.rows[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(delivery, 'Webhook delivery should become DELIVERED');
    assert.equal(delivery.status, 'DELIVERED');
    assert.equal(delivery.attempts, 2); // 1 failed + 1 retry succeeded

    // Verify HMAC-SHA256 webhook signature
    const evt1 = receivedEvents[0];
    assert.ok(evt1.eventId.startsWith('evt_'));
    assert.equal(
      evt1.signature,
      signWebhookPayload(credentials.webhookSecret, evt1.timestamp, evt1.raw)
    );

    // Status check shows PAID
    const statusRes = await fetch(`${baseUrl}/api/merchant/payment-requests/ORD-200`, {
      headers: { 'x-api-key': credentials.apiKey },
    });
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).paymentRequest.status, 'PAID');

    // Refund succeeds once and returns money to customer
    const refundRes = await fetch(`${baseUrl}/api/merchant/payment-requests/ORD-200/refund`, {
      method: 'POST',
      headers: { 'x-api-key': credentials.apiKey },
    });
    assert.equal(refundRes.status, 200);
    assert.equal((await refundRes.json()).paymentRequest.status, 'REFUNDED');

    // Second refund is rejected (no double refunds)
    const doubleRefund = await fetch(`${baseUrl}/api/merchant/payment-requests/ORD-200/refund`, {
      method: 'POST',
      headers: { 'x-api-key': credentials.apiKey },
    });
    assert.equal(doubleRefund.status, 409);

    // Balances: customer back to 30000, merchant back to 0
    const custBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [customer.account.id]);
    const merchBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [merchantAccount.id]);
    assert.equal(custBal.rows[0].balance_paise, '30000');
    assert.equal(merchBal.rows[0].balance_paise, '0');
  } finally {
    await new Promise((resolve) => webhookServer.close(resolve));
  }
});

test('Merchant API 3: Expired payment request cannot be approved (410 Gone)', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'Owner 3',
    phone: '9666666604',
    vpa: 'owner3@turrantpe',
  });
  const customer = await signupAndFund(baseUrl, {
    fullName: 'Cust 3',
    phone: '9666666605',
    vpa: 'cust3@turrantpe',
    depositPaise: 10000,
  });

  const mRes = await fetch(`${baseUrl}/api/merchants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ businessName: 'Store 3', vpa: 'store3@turrantpe' }),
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
    body: JSON.stringify({ orderId: 'ORD-EXP', amountPaise: 2000, expiresInSeconds: 60 }),
  });
  const { paymentRequest } = await prRes.json();

  // Force expiry in DB
  await pool.query("UPDATE payment_requests SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [
    paymentRequest.id,
  ]);

  const approveRes = await fetch(`${baseUrl}/api/checkout/${paymentRequest.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ pin: '1234' }),
  });
  assert.equal(approveRes.status, 410);
});

test('Merchant API 4: End-to-end demo shop checkout with registered redirectUrl, PIN approval, and status verification', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'Demo Owner',
    phone: '9666666606',
    vpa: 'demoown@turrantpe',
  });
  const customer = await signupAndFund(baseUrl, {
    fullName: 'Demo Buyer',
    phone: '9666666607',
    vpa: 'demobuy@turrantpe',
    depositPaise: 20000,
  });

  const mRes = await fetch(`${baseUrl}/api/merchants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({ businessName: 'Demo Shop E2E', vpa: 'demoshope2e@turrantpe' }),
  });
  const { merchant } = await mRes.json();

  // Register both Webhook URL and Redirect URL (default http://localhost:5174)
  const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
    body: JSON.stringify({
      webhookUrl: 'http://127.0.0.1:59998/webhook',
      redirectUrl: 'http://localhost:5174',
    }),
  });
  assert.equal(credRes.status, 200);
  const { credentials } = await credRes.json();
  assert.equal(credentials.redirectUrl, 'http://localhost:5174/');

  // Shop creates payment request with redirectUrl matching registered origin
  const prRes = await fetch(`${baseUrl}/api/merchant/payment-requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
    body: JSON.stringify({
      orderId: 'ORD-E2E-1',
      amountPaise: 6000,
      expiresInSeconds: 900,
      note: 'Filter Coffee',
      redirectUrl: 'http://localhost:5174/?orderId=ORD-E2E-1',
    }),
  });
  assert.equal(prRes.status, 201);
  const { paymentRequest } = await prRes.json();

  // Checkout page loads redirectUrl from server
  const getCheckout = await fetch(`${baseUrl}/api/checkout/${paymentRequest.id}`, {
    headers: { Cookie: customer.cookie },
  });
  assert.equal(getCheckout.status, 200);
  const checkoutData = await getCheckout.json();
  assert.equal(checkoutData.checkout.redirectUrl, 'http://localhost:5174/?orderId=ORD-E2E-1');

  // Customer approves with 4-digit UPI PIN
  const approveRes = await fetch(`${baseUrl}/api/checkout/${paymentRequest.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: customer.cookie },
    body: JSON.stringify({ pin: '1234' }),
  });
  assert.equal(approveRes.status, 200);

  // Shop backend verifies status is PAID
  const statusRes = await fetch(`${baseUrl}/api/merchant/payment-requests/ORD-E2E-1`, {
    headers: { 'x-api-key': credentials.apiKey },
  });
  assert.equal(statusRes.status, 200);
  assert.equal((await statusRes.json()).paymentRequest.status, 'PAID');
});
