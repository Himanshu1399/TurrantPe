// Adds REVERSED payment status, SYSTEM suspense account, and payment_events Money Trail table.

export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE payments DROP CONSTRAINT payments_status_check;
    ALTER TABLE payments ADD CONSTRAINT payments_status_check
      CHECK (status IN ('PENDING', 'SUCCESS', 'FAILED', 'REVERSED'));

    INSERT INTO accounts (account_type, vpa, balance_paise, status)
    VALUES ('SYSTEM', 'suspense@turrantpe', 0, 'ACTIVE')
    ON CONFLICT (vpa) DO NOTHING;

    CREATE TABLE payment_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
      step TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_payment_events_payment_id ON payment_events(payment_id, created_at ASC);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS payment_events;
    DELETE FROM accounts WHERE vpa = 'suspense@turrantpe' AND account_type = 'SYSTEM';
    ALTER TABLE payments DROP CONSTRAINT payments_status_check;
    ALTER TABLE payments ADD CONSTRAINT payments_status_check
      CHECK (status IN ('PENDING', 'SUCCESS', 'FAILED'));
  `);
};
