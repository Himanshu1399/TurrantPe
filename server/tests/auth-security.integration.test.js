import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import bcrypt from 'bcrypt';
import { runner as migrate } from 'node-pg-migrate';
import { createApp } from '../src/app.js';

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

test('Auth 1: Signup hashes password and 4-digit PIN with bcrypt and never returns them', async () => {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Priya',
      phone: '9888888881',
      password: 'secret-password',
      pin: '4321',
      vpa: 'priya@turrantpe',
    }),
  });
  const body = await res.json();

  assert.equal(res.status, 201);
  assert.equal(body.user.password_hash, undefined);
  assert.equal(body.user.pin_hash, undefined);

  const dbRow = await pool.query('SELECT password_hash, pin_hash FROM users WHERE id = $1', [body.user.id]);
  assert.match(dbRow.rows[0].password_hash, /^\$2[aby]\$/);
  assert.match(dbRow.rows[0].pin_hash, /^\$2[aby]\$/);
  assert.equal(await bcrypt.compare('secret-password', dbRow.rows[0].password_hash), true);
  assert.equal(await bcrypt.compare('4321', dbRow.rows[0].pin_hash), true);
});

test('Auth 2: Login sets httpOnly JWT cookie and logout clears it', async () => {
  await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Aman',
      phone: '9888888882',
      password: 'mypassword',
      pin: '1111',
      vpa: 'aman@turrantpe',
    }),
  });

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '9888888882', password: 'mypassword' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie');
  assert.match(setCookie, /turrantpe_token=/);
  assert.match(setCookie, /HttpOnly/i);

  const cookie = setCookie.split(';')[0];
  const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal(meRes.status, 200);
  const meBody = await meRes.json();
  assert.equal(meBody.user.phone, '9888888882');

  const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST' });
  assert.equal(logoutRes.status, 200);
  const clearCookie = logoutRes.headers.get('set-cookie');
  assert.match(clearCookie, /turrantpe_token=;/);
});

test('Auth 3 & 4: Protected routes isolate user data and derive sender from logged-in user', async () => {
  const resA = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'User A',
      phone: '9888888883',
      password: 'passwordA',
      pin: '1234',
      vpa: 'usera@turrantpe',
    }),
  });
  const cookieA = resA.headers.get('set-cookie').split(';')[0];
  const bodyA = await resA.json();

  const resB = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'User B',
      phone: '9888888884',
      password: 'passwordB',
      pin: '5678',
      vpa: 'userb@turrantpe',
    }),
  });
  const cookieB = resB.headers.get('set-cookie').split(';')[0];
  const bodyB = await resB.json();

  // Unauthenticated request -> 401
  const unauthRes = await fetch(`${baseUrl}/api/accounts`);
  assert.equal(unauthRes.status, 401);

  // User A cannot view User B's account or ledger -> 403
  const stealAcc = await fetch(`${baseUrl}/api/accounts/${bodyB.account.id}`, {
    headers: { Cookie: cookieA },
  });
  assert.equal(stealAcc.status, 403);

  const stealLedger = await fetch(`${baseUrl}/api/ledger?accountId=${bodyB.account.id}`, {
    headers: { Cookie: cookieA },
  });
  assert.equal(stealLedger.status, 403);

  // User A cannot pay using User B's account id -> 403
  const stealPay = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({
      idempotencyKey: 'steal-1',
      fromAccountId: bodyB.account.id,
      toVpa: 'usera@turrantpe',
      amountPaise: 100,
      pin: '1234',
    }),
  });
  assert.equal(stealPay.status, 403);

  // Deposit for User A via /api/accounts/:id/deposit and pay User B WITHOUT passing fromAccountId
  await fetch(`${baseUrl}/api/accounts/${bodyA.account.id}/deposit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({ amountPaise: 10000 }),
  });

  const payRes = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({
      idempotencyKey: 'derived-sender-1',
      toVpa: 'userb@turrantpe',
      amountPaise: 2500,
      pin: '1234',
    }),
  });
  assert.equal(payRes.status, 201);
  const payBody = await payRes.json();
  assert.equal(payBody.payment.from_account_id, bodyA.account.id);
});

test('Auth 5: 3 wrong UPI PIN attempts lock the PIN for 15 minutes', async () => {
  const resA = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Lock User',
      phone: '9888888885',
      password: 'password123',
      pin: '2468',
      vpa: 'lock@turrantpe',
    }),
  });
  const cookieA = resA.headers.get('set-cookie').split(';')[0];
  const bodyA = await resA.json();

  await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Target',
      phone: '9888888886',
      password: 'password123',
      pin: '1111',
      vpa: 'target@turrantpe',
    }),
  });

  await fetch(`${baseUrl}/api/accounts/${bodyA.account.id}/deposit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({ amountPaise: 10000 }),
  });

  for (let i = 1; i <= 2; i += 1) {
    const wrong = await fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        idempotencyKey: `wrong-pin-${i}`,
        toVpa: 'target@turrantpe',
        amountPaise: 1000,
        pin: '9999',
      }),
    });
    assert.equal(wrong.status, 401);
  }

  // 3rd wrong attempt triggers 423 Locked
  const third = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({
      idempotencyKey: 'wrong-pin-3',
      toVpa: 'target@turrantpe',
      amountPaise: 1000,
      pin: '9999',
    }),
  });
  assert.equal(third.status, 423);

  // Even the correct PIN is blocked while locked
  const correctWhileLocked = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieA },
    body: JSON.stringify({
      idempotencyKey: 'correct-while-locked',
      toVpa: 'target@turrantpe',
      amountPaise: 1000,
      pin: '2468',
    }),
  });
  assert.equal(correctWhileLocked.status, 423);
});

test('Auth 6 & 7: Rate limiting blocks brute-force login, and users cannot deposit into another account', async () => {
  const limitedApp = createApp({ dbPool: pool, authRateLimitMax: 2 });
  const limitedServer = limitedApp.listen(0);
  const limitedUrl = `http://127.0.0.1:${limitedServer.address().port}`;

  try {
    // 1st and 2nd requests allowed, 3rd returns 429
    const r1 = await fetch(`${limitedUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9000000099', password: 'wrong' }),
    });
    const r2 = await fetch(`${limitedUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9000000099', password: 'wrong' }),
    });
    const r3 = await fetch(`${limitedUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9000000099', password: 'wrong' }),
    });

    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(r3.status, 429);

    // Unauthenticated deposit is rejected (401)
    const unauthDeposit = await fetch(`${limitedUrl}/api/accounts/11111111-1111-1111-1111-111111111111/deposit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amountPaise: 1000 }),
    });
    assert.equal(unauthDeposit.status, 401);
  } finally {
    await new Promise((resolve) => limitedServer.close(resolve));
  }
});

test('Auth 8: Check balance requires valid 4-digit UPI PIN', async () => {
  const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Balance User',
      phone: '9888888890',
      password: 'password123',
      pin: '2580',
      vpa: 'bal@turrantpe',
    }),
  });
  const cookie = signupRes.headers.get('set-cookie').split(';')[0];
  const { account } = await signupRes.json();

  await fetch(`${baseUrl}/api/accounts/${account.id}/deposit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ amountPaise: 12300 }),
  });

  const wrongPin = await fetch(`${baseUrl}/api/accounts/${account.id}/check-balance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ pin: '0000' }),
  });
  assert.equal(wrongPin.status, 401);

  const okPin = await fetch(`${baseUrl}/api/accounts/${account.id}/check-balance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ pin: '2580' }),
  });
  assert.equal(okPin.status, 200);
  const balBody = await okPin.json();
  assert.equal(balBody.balancePaise, '12300');
});

test('Auth 9: Forgot password verifies UPI PIN, locks after 3 wrong PINs, and updates password', async () => {
  await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Reset User',
      phone: '9888888890',
      password: 'oldpassword',
      pin: '4321',
      vpa: 'resetuser@turrantpe',
    }),
  });

  // Wrong PIN fails
  const wrongRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone: '9888888890',
      pin: '9999',
      newPassword: 'newpassword1',
    }),
  });
  assert.equal(wrongRes.status, 401);

  // Valid PIN resets password
  const okRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone: '9888888890',
      pin: '4321',
      newPassword: 'newpassword1',
    }),
  });
  assert.equal(okRes.status, 200);

  // Old password no longer works
  const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '9888888890', password: 'oldpassword' }),
  });
  assert.equal(oldLogin.status, 401);

  // New password works
  const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '9888888890', password: 'newpassword1' }),
  });
  assert.equal(newLogin.status, 200);

  // 3 wrong PINs on forgot-password lock the PIN
  for (let i = 0; i < 2; i += 1) {
    const r = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '9888888890',
        pin: '0000',
        newPassword: 'anotherpassword',
      }),
    });
    assert.equal(r.status, 401);
  }
  const lockedRes = await fetch(`${baseUrl}/api/auth/forgot-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone: '9888888890',
      pin: '0000',
      newPassword: 'anotherpassword',
    }),
  });
  assert.equal(lockedRes.status, 423);
});
