import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { runner as migrate } from 'node-pg-migrate';
import { createApp } from '../src/app.js';
import { resetChaosState } from '../src/modules/dev/chaos.js';
import { reversePendingPayment } from '../src/modules/payment/payment.repository.js';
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
let stopHookCalled = false;

before(async () => {
  await migrate({
    databaseUrl: TEST_DB_URL,
    dir: MIGRATIONS_DIR,
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: () => {},
  });

  const app = createApp({
    dbPool: pool,
    enableChaos: true,
    authRateLimitMax: 50,
    onStopAfterDebit: async () => {
      stopHookCalled = true;
    },
  });
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  stopHookCalled = false;
  await resetTestDb();
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await pool.end();
});

test('Failure 1: 2-step transfer uses suspense@turrantpe, nets suspense to 0, and records Money Trail', async () => {
  const sender = await signupAndFund(baseUrl, {
    fullName: 'Sender',
    phone: '9777777701',
    vpa: 's1@turrantpe',
    depositPaise: 20000,
  });
  const receiver = await signupAndFund(baseUrl, {
    fullName: 'Receiver',
    phone: '9777777702',
    vpa: 'r1@turrantpe',
  });

  const payRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({
      idempotencyKey: 'two-step-1',
      toVpa: receiver.account.vpa,
      amountPaise: 6000,
      pin: '1234',
    }),
  });
  assert.equal(payRes.status, 201);
  const { payment } = await payRes.json();
  assert.equal(payment.status, 'SUCCESS');

  const suspenseRes = await pool.query("SELECT balance_paise FROM accounts WHERE vpa = 'suspense@turrantpe'");
  assert.equal(suspenseRes.rows[0].balance_paise, '0');

  const trailRes = await fetch(`${baseUrl}/api/payments/${payment.id}/trail`, {
    headers: { Cookie: sender.cookie },
  });
  assert.equal(trailRes.status, 200);
  const trail = await trailRes.json();
  assert.deepEqual(
    trail.events.map((e) => e.step),
    ['PAYMENT_INITIATED', 'SENDER_DEBITED', 'RECEIVER_CREDITED', 'PAYMENT_SUCCESS']
  );
});

test('Failure 2: Credit bank failure reverses money to sender and marks payment REVERSED', async () => {
  const sender = await signupAndFund(baseUrl, {
    fullName: 'Sender',
    phone: '9777777703',
    vpa: 's2@turrantpe',
    depositPaise: 20000,
  });
  const receiver = await signupAndFund(baseUrl, {
    fullName: 'Receiver',
    phone: '9777777704',
    vpa: 'r2@turrantpe',
  });

  await fetch(`${baseUrl}/api/dev/chaos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({ creditBankFails: true }),
  });

  const payRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({
      idempotencyKey: 'credit-fail-1',
      toVpa: receiver.account.vpa,
      amountPaise: 7500,
      pin: '1234',
    }),
  });
  assert.equal(payRes.status, 502);
  const payBody = await payRes.json();
  assert.equal(payBody.payment.status, 'REVERSED');

  const sBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [sender.account.id]);
  const rBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [receiver.account.id]);
  const susBal = await pool.query("SELECT balance_paise FROM accounts WHERE vpa = 'suspense@turrantpe'");
  assert.equal(sBal.rows[0].balance_paise, '20000');
  assert.equal(rBal.rows[0].balance_paise, '0');
  assert.equal(susBal.rows[0].balance_paise, '0');

  const trailRes = await fetch(`${baseUrl}/api/payments/${payBody.payment.id}/trail`, {
    headers: { Cookie: sender.cookie },
  });
  const trail = await trailRes.json();
  assert.equal(trail.events.some((e) => e.step === 'CREDIT_BANK_FAILED'), true);
  assert.equal(trail.events.some((e) => e.step === 'PAYMENT_REVERSED'), true);
});

test('Failure 3: Concurrent reversals never reverse the same PENDING payment twice', async () => {
  const sender = await signupAndFund(baseUrl, {
    fullName: 'Sender',
    phone: '9777777705',
    vpa: 's3@turrantpe',
    depositPaise: 20000,
  });
  const receiver = await signupAndFund(baseUrl, {
    fullName: 'Receiver',
    phone: '9777777706',
    vpa: 'r3@turrantpe',
  });

  await fetch(`${baseUrl}/api/dev/chaos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({ stopAfterDebit: true }),
  });

  const payRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({
      idempotencyKey: 'double-rev-1',
      toVpa: receiver.account.vpa,
      amountPaise: 5000,
      pin: '1234',
    }),
  });
  assert.equal(stopHookCalled, true);
  const { payment } = await payRes.json();
  assert.equal(payment.status, 'PENDING');

  // Fire two reversals concurrently
  const [rev1, rev2] = await Promise.all([
    reversePendingPayment(pool, payment.id, 'Concurrent test 1'),
    reversePendingPayment(pool, payment.id, 'Concurrent test 2'),
  ]);

  const resolvedFlags = [rev1.alreadyResolved, rev2.alreadyResolved].sort();
  assert.deepEqual(resolvedFlags, [false, true]);

  const sBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [sender.account.id]);
  const susBal = await pool.query("SELECT balance_paise FROM accounts WHERE vpa = 'suspense@turrantpe'");
  assert.equal(sBal.rows[0].balance_paise, '20000');
  assert.equal(susBal.rows[0].balance_paise, '0');
});

test('Failure 4: Recovery job resolves PENDING payment left after server stop/restart', async () => {
  const sender = await signupAndFund(baseUrl, {
    fullName: 'Sender',
    phone: '9777777707',
    vpa: 's4@turrantpe',
    depositPaise: 20000,
  });
  const receiver = await signupAndFund(baseUrl, {
    fullName: 'Receiver',
    phone: '9777777708',
    vpa: 'r4@turrantpe',
  });

  await fetch(`${baseUrl}/api/dev/chaos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({ stopAfterDebit: true }),
  });

  const payRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({
      idempotencyKey: 'recover-1',
      toVpa: receiver.account.vpa,
      amountPaise: 9000,
      pin: '1234',
    }),
  });
  const { payment } = await payRes.json();
  assert.equal(payment.status, 'PENDING');

  // Money is currently in suspense
  const susMid = await pool.query("SELECT balance_paise FROM accounts WHERE vpa = 'suspense@turrantpe'");
  assert.equal(susMid.rows[0].balance_paise, '9000');

  // Simulate server restart recovery job
  const recoveryResult = await recoverPendingPayments(pool, { staleAfterMs: 0 });
  assert.equal(recoveryResult.settled, 1);

  const rBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [receiver.account.id]);
  const susAfter = await pool.query("SELECT balance_paise FROM accounts WHERE vpa = 'suspense@turrantpe'");
  assert.equal(rBal.rows[0].balance_paise, '9000');
  assert.equal(susAfter.rows[0].balance_paise, '0');
});

test('Failure 5 & 6: Slow response records Money Trail step, and /api/dev/chaos returns 404 in production', async () => {
  const sender = await signupAndFund(baseUrl, {
    fullName: 'Sender',
    phone: '9777777709',
    vpa: 's5@turrantpe',
    depositPaise: 15000,
  });
  const receiver = await signupAndFund(baseUrl, {
    fullName: 'Receiver',
    phone: '9777777710',
    vpa: 'r5@turrantpe',
  });

  await fetch(`${baseUrl}/api/dev/chaos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({ slowResponseMs: 120 }),
  });

  const payRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({
      idempotencyKey: 'slow-1',
      toVpa: receiver.account.vpa,
      amountPaise: 3000,
      pin: '1234',
    }),
  });
  assert.equal(payRes.status, 201);
  const { payment } = await payRes.json();

  const trailRes = await fetch(`${baseUrl}/api/payments/${payment.id}/trail`, {
    headers: { Cookie: sender.cookie },
  });
  const trail = await trailRes.json();
  assert.equal(trail.events.some((e) => e.step === 'CREDIT_BANK_SLOW'), true);

  // Chaos disabled by default when ENABLE_CHAOS != true
  const prodApp = createApp({ dbPool: pool, enableChaos: false });
  const prodServer = prodApp.listen(0);
  try {
    const prodUrl = `http://127.0.0.1:${prodServer.address().port}`;
    const chaosRes = await fetch(`${prodUrl}/api/dev/chaos`);
    assert.equal(chaosRes.status, 404);
  } finally {
    await new Promise((resolve) => prodServer.close(resolve));
  }
});

test('Failure 7: Separate DB connection sees PENDING payment and sender DEBIT during slow credit delay', async () => {
  const sender = await signupAndFund(baseUrl, {
    fullName: 'Sender',
    phone: '9777777711',
    vpa: 's6@turrantpe',
    depositPaise: 20000,
  });
  const receiver = await signupAndFund(baseUrl, {
    fullName: 'Receiver',
    phone: '9777777712',
    vpa: 'r6@turrantpe',
  });

  await fetch(`${baseUrl}/api/dev/chaos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
    body: JSON.stringify({ slowResponseMs: 2000 }),
  });

  const separatePool = new pg.Pool({ connectionString: TEST_DB_URL });
  try {
    // Start the payment without awaiting it yet
    const payPromise = fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sender.cookie },
      body: JSON.stringify({
        idempotencyKey: 'mid-delay-check-1',
        toVpa: receiver.account.vpa,
        amountPaise: 6500,
        pin: '1234',
      }),
    });

    // Poll from the separate DB connection while Step 2 is delayed
    let midPayment = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const res = await separatePool.query(
        "SELECT id, status, amount_paise FROM payments WHERE idempotency_key = 'mid-delay-check-1'"
      );
      if (res.rows[0]) {
        midPayment = res.rows[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.ok(midPayment, 'Separate DB connection should see committed payment during delay');
    assert.equal(midPayment.status, 'PENDING');

    const senderBalMid = await separatePool.query(
      'SELECT balance_paise FROM accounts WHERE id = $1',
      [sender.account.id]
    );
    assert.equal(senderBalMid.rows[0].balance_paise, '13500');

    const debitMid = await separatePool.query(
      "SELECT entry_type, amount_paise FROM ledger_entries WHERE payment_id = $1 AND account_id = $2",
      [midPayment.id, sender.account.id]
    );
    assert.equal(debitMid.rows.length, 1);
    assert.equal(debitMid.rows[0].entry_type, 'DEBIT');
    assert.equal(debitMid.rows[0].amount_paise, '6500');

    const payRes = await payPromise;
    assert.equal(payRes.status, 201);
    const { payment } = await payRes.json();
    assert.equal(payment.status, 'SUCCESS');
  } finally {
    await separatePool.end();
  }
});
