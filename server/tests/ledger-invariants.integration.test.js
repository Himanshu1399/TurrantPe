import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { runner as migrate } from 'node-pg-migrate';
import { createApp } from '../src/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

function resolveTestDatabaseUrl() {
  if (process.env.TEST_DATABASE_URL) {
    return process.env.TEST_DATABASE_URL;
  }
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL or TEST_DATABASE_URL is required');
  }
  const url = new URL(process.env.DATABASE_URL);
  const mainDb = url.pathname.replace(/^\//, '');
  url.pathname = '/turrantpe_test';
  if (mainDb === 'turrantpe_test') {
    throw new Error('Main DATABASE_URL cannot be the same as test database');
  }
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

async function signupUser(baseUrl, { fullName, phone, password = 'password123', pin = '1234', vpa }) {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fullName, phone, password, pin, vpa }),
  });
  assert.equal(res.status, 201);
  const setCookie = res.headers.get('set-cookie');
  const cookie = setCookie.split(';')[0];
  const body = await res.json();
  return { ...body, cookie };
}

async function creditTestFunds(baseUrl, accountId, amountPaise, cookie) {
  const res = await fetch(`${baseUrl}/api/accounts/${accountId}/deposit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ amountPaise }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).account;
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

  const app = createApp({ dbPool: pool, authRateLimitMax: 100 });
  server = app.listen(0);
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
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

test('1. Test funds via /api/dev create ledger entries with SYSTEM debit', async () => {
  const { account, cookie } = await signupUser(baseUrl, {
    fullName: 'Asha',
    phone: '9000000001',
    vpa: 'asha@turrantpe',
  });

  await creditTestFunds(baseUrl, account.id, 50000, cookie);
  await creditTestFunds(baseUrl, account.id, 25000, cookie);

  const sysRes = await pool.query("SELECT id, balance_paise FROM accounts WHERE vpa = 'system@turrantpe' AND account_type = 'SYSTEM'");
  assert.equal(sysRes.rows[0].balance_paise, '-75000');

  const userLedger = await pool.query(
    'SELECT entry_type, amount_paise, balance_after_paise FROM ledger_entries WHERE account_id = $1 ORDER BY created_at ASC',
    [account.id]
  );
  assert.equal(userLedger.rows.length, 2);
  assert.equal(userLedger.rows[0].entry_type, 'CREDIT');
  assert.equal(userLedger.rows[0].amount_paise, '50000');
  assert.equal(userLedger.rows[1].entry_type, 'CREDIT');
  assert.equal(userLedger.rows[1].amount_paise, '25000');
  assert.equal(userLedger.rows[1].balance_after_paise, '75000');
});

test('2. Every transfer creates one DEBIT and one CREDIT in the same transaction (and rolls back on failure)', async () => {
  const s1 = await signupUser(baseUrl, {
    fullName: 'Sender',
    phone: '9000000002',
    pin: '1234',
    vpa: 'sender@turrantpe',
  });
  const s2 = await signupUser(baseUrl, {
    fullName: 'Receiver',
    phone: '9000000003',
    pin: '5678',
    vpa: 'receiver@turrantpe',
  });
  await creditTestFunds(baseUrl, s1.account.id, 30000, s1.cookie);

  const failRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: s1.cookie },
    body: JSON.stringify({
      idempotencyKey: 'tx-fail-pin',
      toVpa: s2.account.vpa,
      amountPaise: 10000,
      pin: '0000',
    }),
  });
  assert.equal(failRes.status, 401);

  const failedPayments = await pool.query("SELECT * FROM payments WHERE idempotency_key = 'tx-fail-pin'");
  assert.equal(failedPayments.rows.length, 0);

  const okRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: s1.cookie },
    body: JSON.stringify({
      idempotencyKey: 'tx-ok-1',
      toVpa: s2.account.vpa,
      amountPaise: 12000,
      pin: '1234',
    }),
  });
  assert.equal(okRes.status, 201);
  const { payment } = await okRes.json();

  const entries = await pool.query(
    'SELECT account_id, entry_type, amount_paise FROM ledger_entries WHERE payment_id = $1 ORDER BY created_at ASC, entry_type ASC',
    [payment.id]
  );
  assert.equal(entries.rows.length, 4);
  assert.equal(
    entries.rows.filter((e) => e.account_id === s1.account.id && e.entry_type === 'DEBIT').length,
    1
  );
  assert.equal(
    entries.rows.filter((e) => e.account_id === s2.account.id && e.entry_type === 'CREDIT').length,
    1
  );
});

test('3. Each account balance equals the sum of its ledger entries', async () => {
  const s1 = await signupUser(baseUrl, { fullName: 'User One', phone: '9000000004', vpa: 'one@turrantpe' });
  const s2 = await signupUser(baseUrl, { fullName: 'User Two', phone: '9000000005', vpa: 'two@turrantpe' });
  await creditTestFunds(baseUrl, s1.account.id, 40000, s1.cookie);
  await creditTestFunds(baseUrl, s2.account.id, 10000, s2.cookie);
  await creditTestFunds(baseUrl, s1.account.id, 15000, s1.cookie);

  await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: s1.cookie },
    body: JSON.stringify({
      idempotencyKey: 'sum-check-1',
      toVpa: s2.account.vpa,
      amountPaise: 22500,
      pin: '1234',
    }),
  });

  const audit = await pool.query(`
    SELECT a.vpa,
           a.balance_paise,
           COALESCE(SUM(
             CASE WHEN l.entry_type = 'CREDIT' THEN l.amount_paise ELSE -l.amount_paise END
           ), 0) AS ledger_sum
    FROM accounts a
    LEFT JOIN ledger_entries l ON l.account_id = a.id
    GROUP BY a.id, a.vpa, a.balance_paise
  `);

  assert.equal(audit.rows.length, 4); // system + suspense + one + two
  for (const row of audit.rows) {
    assert.equal(row.balance_paise, row.ledger_sum, `Mismatch for ${row.vpa}`);
  }
});

test('4. Row locking prevents two concurrent payments from spending the same money', async () => {
  const spender = await signupUser(baseUrl, { fullName: 'Spender', phone: '9000000006', vpa: 'spender@turrantpe' });
  const shopA = await signupUser(baseUrl, { fullName: 'Shop A', phone: '9000000007', vpa: 'shopa@turrantpe' });
  const shopB = await signupUser(baseUrl, { fullName: 'Shop B', phone: '9000000008', vpa: 'shopb@turrantpe' });

  await creditTestFunds(baseUrl, spender.account.id, 10000, spender.cookie);

  const [resA, resB] = await Promise.all([
    fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: spender.cookie },
      body: JSON.stringify({
        idempotencyKey: 'concurrent-spend-a',
        toVpa: shopA.account.vpa,
        amountPaise: 8000,
        pin: '1234',
      }),
    }),
    fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: spender.cookie },
      body: JSON.stringify({
        idempotencyKey: 'concurrent-spend-b',
        toVpa: shopB.account.vpa,
        amountPaise: 8000,
        pin: '1234',
      }),
    }),
  ]);

  const statuses = [resA.status, resB.status].sort();
  assert.deepEqual(statuses, [201, 409]);

  const balRes = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [spender.account.id]);
  assert.equal(balRes.rows[0].balance_paise, '2000');
});

test('5. Same idempotency key never charges twice (sequential or concurrent)', async () => {
  const payer = await signupUser(baseUrl, { fullName: 'Payer', phone: '9000000009', vpa: 'payer@turrantpe' });
  const payee = await signupUser(baseUrl, { fullName: 'Payee', phone: '9000000010', vpa: 'payee@turrantpe' });
  await creditTestFunds(baseUrl, payer.account.id, 20000, payer.cookie);

  const payload = JSON.stringify({
    idempotencyKey: 'same-key-123',
    toVpa: payee.account.vpa,
    amountPaise: 7000,
    pin: '1234',
  });

  const [r1, r2] = await Promise.all([
    fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: payer.cookie },
      body: payload,
    }),
    fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: payer.cookie },
      body: payload,
    }),
  ]);

  const b1 = await r1.json();
  const b2 = await r2.json();
  assert.equal(b1.payment.id, b2.payment.id);

  const r3 = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: payer.cookie },
    body: payload,
  });
  const b3 = await r3.json();
  assert.equal(r3.status, 200);
  assert.equal(b3.idempotentReplay, true);
  assert.equal(b3.payment.id, b1.payment.id);

  const payerBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [payer.account.id]);
  const payeeBal = await pool.query('SELECT balance_paise FROM accounts WHERE id = $1', [payee.account.id]);
  assert.equal(payerBal.rows[0].balance_paise, '13000');
  assert.equal(payeeBal.rows[0].balance_paise, '7000');
});

test('6. Quick Pay directory only shows users/merchants after a real transaction', async () => {
  const s1 = await signupUser(baseUrl, { fullName: 'Meet', phone: '9000000011', vpa: 'meet@turrantpe' });
  const s2 = await signupUser(baseUrl, { fullName: 'Himanshu', phone: '9000000012', vpa: 'himanshu@turrantpe' });
  await creditTestFunds(baseUrl, s1.account.id, 20000, s1.cookie);

  const emptyDirRes = await fetch(`${baseUrl}/api/accounts/directory`, {
    headers: { Cookie: s1.cookie },
  });
  const emptyDir = await emptyDirRes.json();
  assert.equal(emptyDirRes.status, 200);
  assert.deepEqual(emptyDir.directory, []);

  const payRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: s1.cookie },
    body: JSON.stringify({
      idempotencyKey: 'dir-test-1',
      toVpa: s2.account.vpa,
      amountPaise: 5000,
      pin: '1234',
    }),
  });
  assert.equal(payRes.status, 201);

  const filledDirRes = await fetch(`${baseUrl}/api/accounts/directory`, {
    headers: { Cookie: s1.cookie },
  });
  const filledDir = await filledDirRes.json();
  assert.equal(filledDirRes.status, 200);
  assert.equal(filledDir.directory.length, 1);
  assert.equal(filledDir.directory[0].vpa, 'himanshu@turrantpe');
});
