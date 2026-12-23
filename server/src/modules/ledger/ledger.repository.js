export async function insertLedgerPair(
  client,
  { paymentId, fromAccountId, toAccountId, amountPaise, fromBalanceAfter, toBalanceAfter }
) {
  const { rows } = await client.query(
    `INSERT INTO ledger_entries
       (payment_id, account_id, entry_type, amount_paise, balance_after_paise)
     VALUES
       ($1, $2, 'DEBIT', $3, $4),
       ($1, $5, 'CREDIT', $3, $6)
     RETURNING id, payment_id, account_id, entry_type, amount_paise, balance_after_paise, created_at`,
    [paymentId, fromAccountId, amountPaise, fromBalanceAfter, toAccountId, toBalanceAfter]
  );
  return rows;
}

export async function listLedgerByAccountId(dbPool, accountId, limit = 50) {
  const { rows } = await dbPool.query(
    `SELECT l.id,
            l.payment_id,
            l.account_id,
            l.entry_type,
            l.amount_paise,
            l.balance_after_paise,
            l.created_at,
            p.note,
            p.status AS payment_status,
            cp.vpa AS counterparty_vpa,
            cp.account_type AS counterparty_type,
            COALESCE(u.full_name, m.business_name, 'TurrantPe System') AS counterparty_name
     FROM ledger_entries l
     JOIN payments p ON p.id = l.payment_id
     JOIN accounts cp ON cp.id = CASE
       WHEN l.account_id = p.from_account_id THEN p.to_account_id
       ELSE p.from_account_id
     END
     LEFT JOIN users u ON u.id = cp.user_id
     LEFT JOIN merchants m ON m.id = cp.merchant_id
     WHERE l.account_id = $1
     ORDER BY l.created_at DESC
     LIMIT $2`,
    [accountId, limit]
  );
  return rows;
}

export async function listLedgerByPaymentId(dbPool, paymentId) {
  const { rows } = await dbPool.query(
    `SELECT id, payment_id, account_id, entry_type, amount_paise, balance_after_paise, created_at
     FROM ledger_entries
     WHERE payment_id = $1
     ORDER BY entry_type ASC`,
    [paymentId]
  );
  return rows;
}
