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
