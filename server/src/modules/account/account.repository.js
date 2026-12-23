import crypto from 'node:crypto';
import { insertLedgerPair } from '../ledger/index.js';
import { notifyUser } from '../events/realtime.js';

const SYSTEM_VPA = 'system@turrantpe';

async function fundAccountInTx(
  client,
  { targetAccountId, amountPaise, idempotencyKey, note }
) {
  const sysLookup = await client.query(
    `SELECT id FROM accounts WHERE vpa = $1 AND account_type = 'SYSTEM'`,
    [SYSTEM_VPA]
  );
  const systemAccount = sysLookup.rows[0];
  if (!systemAccount) {
    throw new Error('SYSTEM funding account not initialized');
  }

  // Lock SYSTEM and target account in deterministic ID order
  await client.query(
    `SELECT id FROM accounts WHERE id IN ($1, $2) ORDER BY id ASC FOR UPDATE`,
    [systemAccount.id, targetAccountId]
  );

  const debitRes = await client.query(
    `UPDATE accounts
     SET balance_paise = balance_paise - $1
     WHERE id = $2
     RETURNING balance_paise`,
    [amountPaise, systemAccount.id]
  );

  const creditRes = await client.query(
    `UPDATE accounts
     SET balance_paise = balance_paise + $1
     WHERE id = $2
     RETURNING id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at`,
    [amountPaise, targetAccountId]
  );

  const systemBalanceAfter = debitRes.rows[0].balance_paise;
  const targetAccount = creditRes.rows[0];

  const paymentRes = await client.query(
    `INSERT INTO payments (idempotency_key, from_account_id, to_account_id, amount_paise, note, status)
     VALUES ($1, $2, $3, $4, $5, 'SUCCESS')
     RETURNING id`,
    [idempotencyKey, systemAccount.id, targetAccountId, amountPaise, note]
  );

  await insertLedgerPair(client, {
    paymentId: paymentRes.rows[0].id,
    fromAccountId: systemAccount.id,
    toAccountId: targetAccountId,
    amountPaise,
    fromBalanceAfter: systemBalanceAfter,
    toBalanceAfter: targetAccount.balance_paise,
  });

  return targetAccount;
}

export async function createUserAccount(dbPool, { userId, vpa, initialBalancePaise = 0 }) {
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO accounts (user_id, vpa, balance_paise)
       VALUES ($1, $2, 0)
       RETURNING id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at`,
      [userId, vpa]
    );
    let account = rows[0];

    if (initialBalancePaise > 0) {
      account = await fundAccountInTx(client, {
        targetAccountId: account.id,
        amountPaise: initialBalancePaise,
        idempotencyKey: `opening:${account.id}`,
        note: 'Opening balance',
      });
    }

    await client.query('COMMIT');
    notifyUser(userId, 'wallet_updated', { accountId: account.id });
    return account;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function isAccountOwnedByUser(dbPool, accountId, userId) {
  const { rows } = await dbPool.query(
    `SELECT 1
     FROM accounts a
     LEFT JOIN merchants m ON m.id = a.merchant_id
     WHERE a.id = $1 AND (a.user_id = $2 OR m.owner_user_id = $2)
     LIMIT 1`,
    [accountId, userId]
  );
  return rows.length > 0;
}

export async function findOwnedAccountByVpa(dbPool, vpa, userId) {
  const { rows } = await dbPool.query(
    `SELECT a.id, a.user_id, a.merchant_id, a.vpa, a.account_type, a.balance_paise, a.status, a.created_at
     FROM accounts a
     LEFT JOIN merchants m ON m.id = a.merchant_id
     WHERE a.vpa = $1 AND (a.user_id = $2 OR m.owner_user_id = $2)
     LIMIT 1`,
    [vpa, userId]
  );
  return rows[0] || null;
}

export async function findPrimaryAccountForUser(dbPool, userId) {
  const { rows } = await dbPool.query(
    `SELECT id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at
     FROM accounts
     WHERE user_id = $1 AND account_type = 'STANDARD' AND status = 'ACTIVE'
     ORDER BY created_at ASC
     LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

export async function findAccountById(dbPool, id) {
  const { rows } = await dbPool.query(
    `SELECT id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at
     FROM accounts
     WHERE id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function findAccountByVpa(dbPool, vpa) {
  const { rows } = await dbPool.query(
    `SELECT id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at
     FROM accounts
     WHERE vpa = $1`,
    [vpa]
  );
  return rows[0] || null;
}

export async function listAccountsByUserId(dbPool, userId) {
  const { rows } = await dbPool.query(
    `SELECT id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at
     FROM accounts
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [userId]
  );
  return rows;
}

export async function listDirectoryVpas(dbPool, userId) {
  const { rows } = await dbPool.query(
    `WITH my_accounts AS (
       SELECT a.id
       FROM accounts a
       LEFT JOIN merchants m ON m.id = a.merchant_id
       WHERE a.user_id = $1 OR m.owner_user_id = $1
     ),
     counterparty_ids AS (
       SELECT CASE
                WHEN p.from_account_id IN (SELECT id FROM my_accounts) THEN p.to_account_id
                ELSE p.from_account_id
              END AS other_id,
              MAX(p.created_at) AS last_tx_at
       FROM payments p
       WHERE p.status = 'SUCCESS'
         AND (
           p.from_account_id IN (SELECT id FROM my_accounts)
           OR p.to_account_id IN (SELECT id FROM my_accounts)
         )
       GROUP BY other_id
     )
     SELECT a.id,
            a.vpa,
            COALESCE(u.full_name, m.business_name) AS label,
            CASE WHEN a.merchant_id IS NOT NULL THEN 'MERCHANT' ELSE 'USER' END AS kind
     FROM counterparty_ids c
     JOIN accounts a ON a.id = c.other_id
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN merchants m ON m.id = a.merchant_id
     WHERE a.account_type = 'STANDARD'
       AND a.status = 'ACTIVE'
       AND a.id NOT IN (SELECT id FROM my_accounts)
     ORDER BY c.last_tx_at DESC
     LIMIT 50`,
    [userId]
  );
  return rows;
}

export async function creditAccountBalance(dbPool, { accountId, amountPaise, idempotencyKey }) {
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    const checkRes = await client.query(
      `SELECT id FROM accounts WHERE id = $1 AND status = 'ACTIVE' AND account_type = 'STANDARD'`,
      [accountId]
    );
    if (!checkRes.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }

    const account = await fundAccountInTx(client, {
      targetAccountId: accountId,
      amountPaise,
      idempotencyKey: idempotencyKey || `credit:${accountId}:${crypto.randomUUID()}`,
      note: 'Simulator test funds',
    });

    await client.query('COMMIT');

    try {
      if (account.user_id) {
        notifyUser(account.user_id, 'wallet_updated', { accountId: account.id });
      } else if (account.merchant_id) {
        const mRes = await dbPool.query(
          `SELECT owner_user_id FROM merchants WHERE id = $1`,
          [account.merchant_id]
        );
        if (mRes.rows[0]?.owner_user_id) {
          notifyUser(mRes.rows[0].owner_user_id, 'wallet_updated', { accountId: account.id });
        }
      }
    } catch {
      // Non-fatal
    }

    return account;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
