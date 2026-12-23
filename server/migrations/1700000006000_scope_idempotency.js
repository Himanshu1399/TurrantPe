// Scopes idempotency_key to initiated_by_user_id on payments.

export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE payments
      ADD COLUMN initiated_by_user_id UUID REFERENCES users(id);

    UPDATE payments p
    SET initiated_by_user_id = COALESCE(a.user_id, m.owner_user_id)
    FROM accounts a
    LEFT JOIN merchants m ON m.id = a.merchant_id
    WHERE p.from_account_id = a.id
      AND p.initiated_by_user_id IS NULL;

    ALTER TABLE payments DROP CONSTRAINT payments_idempotency_key_key;

    CREATE UNIQUE INDEX uq_payments_user_idempotency
      ON payments (initiated_by_user_id, idempotency_key);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS uq_payments_user_idempotency;
    ALTER TABLE payments ADD CONSTRAINT payments_idempotency_key_key UNIQUE (idempotency_key);
    ALTER TABLE payments DROP COLUMN IF EXISTS initiated_by_user_id;
  `);
};
