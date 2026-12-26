import bcrypt from 'bcrypt';

const BCRYPT_ROUNDS = 10;

export async function hashSecret(value) {
  return bcrypt.hash(value, BCRYPT_ROUNDS);
}

export async function verifySecret(value, storedHash) {
  if (!value || !storedHash) return false;
  return bcrypt.compare(value, storedHash);
}

export async function createUserWithAccount(
  dbPool,
  { fullName, phone, email, passwordHash, pinHash, vpa }
) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const userRes = await client.query(
      `INSERT INTO users (full_name, phone, email, password_hash, pin_hash)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, full_name, phone, email, created_at`,
      [fullName, phone, email || null, passwordHash, pinHash]
    );
    const user = userRes.rows[0];

    const accountRes = await client.query(
      `INSERT INTO accounts (user_id, vpa, balance_paise)
       VALUES ($1, $2, 0)
       RETURNING id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at`,
      [user.id, vpa]
    );

    await client.query('COMMIT');
    return { user, account: accountRes.rows[0] };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function findUserById(dbPool, id) {
  const { rows } = await dbPool.query(
    `SELECT id, full_name, phone, email, created_at
     FROM users
     WHERE id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function findUserByPhoneWithPassword(dbPool, phone) {
  const { rows } = await dbPool.query(
    `SELECT id, full_name, phone, email, password_hash, created_at
     FROM users
     WHERE phone = $1`,
    [phone]
  );
  return rows[0] || null;
}

export async function resetPasswordWithPin(dbPool, { phone, pin, newPasswordHash }) {
  const { rows } = await dbPool.query(
    `SELECT id, pin_hash, pin_failed_attempts, pin_locked_until
     FROM users
     WHERE phone = $1`,
    [phone]
  );
  const user = rows[0];
  if (!user) {
    return { ok: false, status: 401, error: 'Invalid phone number or UPI PIN' };
  }

  if (user.pin_locked_until && new Date(user.pin_locked_until) > new Date()) {
    return {
      ok: false,
      status: 423,
      error: 'UPI PIN is locked for 15 minutes due to 3 wrong attempts',
    };
  }

  const pinValid = await verifySecret(pin, user.pin_hash);
  if (!pinValid) {
    const lockRes = await dbPool.query(
      `UPDATE users
       SET pin_failed_attempts = CASE
             WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= NOW() THEN 1
             ELSE pin_failed_attempts + 1
           END,
           pin_locked_until = CASE
             WHEN (CASE WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= NOW() THEN 1 ELSE pin_failed_attempts + 1 END) >= 3
               THEN NOW() + INTERVAL '15 minutes'
             ELSE NULL
           END
       WHERE id = $1
       RETURNING pin_failed_attempts`,
      [user.id]
    );
    const attempts = lockRes.rows[0]?.pin_failed_attempts || 1;
    if (attempts >= 3) {
      return {
        ok: false,
        status: 423,
        error: 'UPI PIN locked for 15 minutes after 3 wrong attempts',
      };
    }
    return { ok: false, status: 401, error: `Invalid UPI PIN (${attempts}/3 attempts)` };
  }

  await dbPool.query(
    `UPDATE users
     SET password_hash = $1,
         pin_failed_attempts = 0,
         pin_locked_until = NULL
     WHERE id = $2`,
    [newPasswordHash, user.id]
  );

  return { ok: true };
}
