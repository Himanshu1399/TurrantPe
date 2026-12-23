class MerchantError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function createMerchantWithAccount(
  dbPool,
  { ownerUserId, businessName, mcc, vpa }
) {
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    const userRes = await client.query(`SELECT id FROM users WHERE id = $1`, [ownerUserId]);
    if (!userRes.rows[0]) {
      throw new MerchantError(404, 'Owner user not found');
    }

    const merchantRes = await client.query(
      `INSERT INTO merchants (owner_user_id, business_name, mcc)
       VALUES ($1, $2, $3)
       RETURNING id, owner_user_id, business_name, mcc, status, created_at`,
      [ownerUserId, businessName, mcc || null]
    );
    const merchant = merchantRes.rows[0];

    const accountRes = await client.query(
      `INSERT INTO accounts (merchant_id, vpa, balance_paise)
       VALUES ($1, $2, 0)
       RETURNING id, user_id, merchant_id, vpa, balance_paise, status, created_at`,
      [merchant.id, vpa]
    );

    await client.query('COMMIT');
    return { merchant, account: accountRes.rows[0] };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function findMerchantById(dbPool, id) {
  const { rows } = await dbPool.query(
    `SELECT m.id, m.owner_user_id, m.business_name, m.mcc, m.status, m.created_at,
            a.id AS account_id, a.vpa, a.balance_paise
     FROM merchants m
     LEFT JOIN accounts a ON a.merchant_id = m.id
     WHERE m.id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function listMerchants(dbPool, { ownerUserId } = {}) {
  if (ownerUserId) {
    const { rows } = await dbPool.query(
      `SELECT m.id, m.owner_user_id, m.business_name, m.mcc, m.status, m.created_at,
              a.id AS account_id, a.vpa, a.balance_paise
       FROM merchants m
       LEFT JOIN accounts a ON a.merchant_id = m.id
       WHERE m.owner_user_id = $1
       ORDER BY m.created_at DESC`,
      [ownerUserId]
    );
    return rows;
  }

  const { rows } = await dbPool.query(
    `SELECT m.id, m.owner_user_id, m.business_name, m.mcc, m.status, m.created_at,
            a.id AS account_id, a.vpa, a.balance_paise
     FROM merchants m
     LEFT JOIN accounts a ON a.merchant_id = m.id
     ORDER BY m.created_at DESC
     LIMIT 50`
  );
  return rows;
}

export { MerchantError };
