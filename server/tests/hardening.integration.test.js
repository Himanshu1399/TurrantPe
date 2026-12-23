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
import { deliverWebhook, retryPendingWebhooks } from '../src/modules/merchant/webhooks.js';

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

test('1. PIN attempt count resets after the 15-minute lock expires', async () => {
  const user = await signupAndFund(baseUrl, {
    fullName: 'Pin Reset User',
    phone: '9444444401',
    vpa: 'pinreset@turrantpe',
    depositPaise: 10000,
  });

  // 3 wrong attempts -> locked (423)
  for (let i = 1; i <= 3; i += 1) {
    const res = await fetch(`${baseUrl}/api/accounts/${user.account.id}/check-balance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
      body: JSON.stringify({ pin: '0000' }),
    });
    assert.equal(res.status, i === 3 ? 423 : 401);
  }

  // Expire the lock in DB
  await pool.query(
    "UPDATE users SET pin_locked_until = NOW() - INTERVAL '1 minute' WHERE id = $1",
    [user.user.id]
  );

  // First wrong attempt after expiry should be 1/3 (401), NOT immediate 423 re-lock
  const afterExpiryWrong = await fetch(
    `${baseUrl}/api/accounts/${user.account.id}/check-balance`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
      body: JSON.stringify({ pin: '0000' }),
    }
  );
  assert.equal(afterExpiryWrong.status, 401);

  const dbUser = await pool.query(
    'SELECT pin_failed_attempts, pin_locked_until FROM users WHERE id = $1',
    [user.user.id]
  );
  assert.equal(dbUser.rows[0].pin_failed_attempts, 1);
  assert.equal(dbUser.rows[0].pin_locked_until, null);
});

test('2. Chaos Mode is disabled unless ENABLE_CHAOS=true', async () => {
  const noChaosApp = createApp({ dbPool: pool, enableChaos: false });
  const noChaosServer = noChaosApp.listen(0);
  try {
    const noChaosUrl = `http://127.0.0.1:${noChaosServer.address().port}`;
    const res = await fetch(`${noChaosUrl}/api/dev/chaos`);
    assert.equal(res.status, 404);
  } finally {
    await new Promise((resolve) => noChaosServer.close(resolve));
  }
});

test('3. Server refuses to start without JWT_SECRET', () => {
  const original = process.env.JWT_SECRET;
  delete process.env.JWT_SECRET;
  try {
    assert.throws(() => createApp({ dbPool: pool }), /JWT_SECRET environment variable is required/);
  } finally {
    process.env.JWT_SECRET = original;
  }
});

test('4. Test deposits are capped at ₹10,000 (1,000,000 paise)', async () => {
  const user = await signupAndFund(baseUrl, {
    fullName: 'Cap User',
    phone: '9444444402',
    vpa: 'cap@turrantpe',
  });

  const overCap = await fetch(`${baseUrl}/api/accounts/${user.account.id}/deposit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
    body: JSON.stringify({ amountPaise: 1_000_001 }),
  });
  assert.equal(overCap.status, 400);

  const atCap = await fetch(`${baseUrl}/api/accounts/${user.account.id}/deposit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
    body: JSON.stringify({ amountPaise: 1_000_000 }),
  });
  assert.equal(atCap.status, 200);
});

test('5. Webhook timeout marks delivery PENDING and retryPendingWebhooks delivers it from DB', async () => {
  const owner = await signupAndFund(baseUrl, {
    fullName: 'WH Owner',
    phone: '9444444403',
    vpa: 'whown@turrantpe',
  });

  let hangFirst = true;
  const deliveredPayloads = [];
  const whServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      if (hangFirst) {
        // Hold open longer than timeoutMs so AbortSignal.timeout fires
        setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200).end('late');
        }, 400);
        return;
      }
      deliveredPayloads.push(JSON.parse(raw));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((resolve) => whServer.listen(0, resolve));
  const webhookUrl = `http://127.0.0.1:${whServer.address().port}/webhook`;

  try {
    const mRes = await fetch(`${baseUrl}/api/merchants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ businessName: 'WH Shop', vpa: 'whshop@turrantpe' }),
    });
    const { merchant } = await mRes.json();

    const credRes = await fetch(`${baseUrl}/api/merchants/${merchant.id}/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ webhookUrl }),
    });
    const { credentials } = await credRes.json();

    // First delivery times out -> stays PENDING in webhook_deliveries
    const first = await deliverWebhook(pool, {
      merchant: {
        id: merchant.id,
        webhook_url: webhookUrl,
        webhook_secret: credentials.webhookSecret,
      },
      eventType: 'payment.succeeded',
      data: { orderId: 'ORD-WH-1' },
      maxAttempts: 1,
      timeoutMs: 80,
    });
    assert.equal(first.delivered, false);
    assert.equal(first.status, 'PENDING');

    // Server recovers; retryPendingWebhooks delivers it from the DB
    hangFirst = false;
    const retryRes = await retryPendingWebhooks(pool, { timeoutMs: 2000 });
    assert.equal(retryRes.delivered, 1);
    assert.equal(deliveredPayloads.length, 1);
    assert.equal(deliveredPayloads[0].data.orderId, 'ORD-WH-1');
  } finally {
    await new Promise((resolve) => whServer.close(resolve));
  }
});

test('6. Production webhook & redirect URLs block private networks and unregistered origins', async () => {
  const prodApp = createApp({ dbPool: pool, nodeEnv: 'production', authRateLimitMax: 50 });
  const prodServer = prodApp.listen(0);
  const prodUrl = `http://127.0.0.1:${prodServer.address().port}`;

  try {
    const owner = await signupAndFund(prodUrl, {
      fullName: 'Prod Owner',
      phone: '9444444404',
      vpa: 'prodown@turrantpe',
    });

    const mRes = await fetch(`${prodUrl}/api/merchants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ businessName: 'Prod Shop', vpa: 'prodshop@turrantpe' }),
    });
    const { merchant } = await mRes.json();

    // Reject http:// and private IPs for webhookUrl in production
    for (const badWebhook of [
      'http://shop.example.com/webhook',
      'https://127.0.0.1:5005/webhook',
      'https://192.168.1.50/webhook',
      'https://169.254.169.254/latest/meta-data',
    ]) {
      const res = await fetch(`${prodUrl}/api/merchants/${merchant.id}/credentials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
        body: JSON.stringify({ webhookUrl: badWebhook }),
      });
      assert.equal(res.status, 400, `Expected 400 for ${badWebhook}`);
    }

    // Valid https:// merchant URLs succeed
    const goodCred = await fetch(`${prodUrl}/api/merchants/${merchant.id}/credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({
        webhookUrl: 'https://shop.example.com/webhook',
        redirectUrl: 'https://shop.example.com/callback',
      }),
    });
    assert.equal(goodCred.status, 200);
    const { credentials } = await goodCred.json();

    // Unregistered or private redirectUrl on payment request is rejected
    const badRedirect = await fetch(`${prodUrl}/api/merchant/payment-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
      body: JSON.stringify({
        orderId: 'ORD-BAD-RED',
        amountPaise: 5000,
        redirectUrl: 'https://evil.example.com/steal',
      }),
    });
    assert.equal(badRedirect.status, 400);

    // Registered origin succeeds and is returned by checkout
    const goodReq = await fetch(`${prodUrl}/api/merchant/payment-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': credentials.apiKey },
      body: JSON.stringify({
        orderId: 'ORD-GOOD-RED',
        amountPaise: 5000,
        redirectUrl: 'https://shop.example.com/orders/ORD-GOOD-RED',
      }),
    });
    assert.equal(goodReq.status, 201);
    const { paymentRequest } = await goodReq.json();

    const checkoutRes = await fetch(`${prodUrl}/api/checkout/${paymentRequest.id}`, {
      headers: { Cookie: owner.cookie },
    });
    assert.equal(checkoutRes.status, 200);
    const checkoutBody = await checkoutRes.json();
    assert.equal(checkoutBody.checkout.redirectUrl, 'https://shop.example.com/orders/ORD-GOOD-RED');
  } finally {
    await new Promise((resolve) => prodServer.close(resolve));
  }
});
