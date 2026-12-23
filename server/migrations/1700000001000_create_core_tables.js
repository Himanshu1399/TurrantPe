// Core schema migration for TurrantPe:
// users, merchants, accounts, payments, and ledger_entries.

export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      email TEXT UNIQUE,
      pin_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE merchants (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      business_name TEXT NOT NULL,
      mcc TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_merchants_owner_user_id ON merchants(owner_user_id);

    CREATE TABLE accounts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      merchant_id UUID REFERENCES merchants(id) ON DELETE CASCADE,
      vpa TEXT NOT NULL UNIQUE,
      balance_paise BIGINT NOT NULL DEFAULT 0 CHECK (balance_paise >= 0),
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN', 'CLOSED')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT chk_account_owner CHECK (
        (user_id IS NOT NULL AND merchant_id IS NULL) OR
        (user_id IS NULL AND merchant_id IS NOT NULL)
      )
    );

    CREATE INDEX idx_accounts_user_id ON accounts(user_id);
    CREATE INDEX idx_accounts_merchant_id ON accounts(merchant_id);

    CREATE TABLE payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      idempotency_key TEXT NOT NULL UNIQUE,
      from_account_id UUID NOT NULL REFERENCES accounts(id),
      to_account_id UUID NOT NULL REFERENCES accounts(id),
      amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
      note TEXT,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'SUCCESS', 'FAILED')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT chk_no_self_payment CHECK (from_account_id <> to_account_id)
    );

    CREATE INDEX idx_payments_from_account ON payments(from_account_id, created_at DESC);
    CREATE INDEX idx_payments_to_account ON payments(to_account_id, created_at DESC);

    CREATE TABLE ledger_entries (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      payment_id UUID NOT NULL REFERENCES payments(id),
      account_id UUID NOT NULL REFERENCES accounts(id),
      entry_type TEXT NOT NULL CHECK (entry_type IN ('DEBIT', 'CREDIT')),
      amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
      balance_after_paise BIGINT NOT NULL CHECK (balance_after_paise >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX idx_ledger_account_created ON ledger_entries(account_id, created_at DESC);
    CREATE INDEX idx_ledger_payment_id ON ledger_entries(payment_id);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS ledger_entries;
    DROP TABLE IF EXISTS payments;
    DROP TABLE IF EXISTS accounts;
    DROP TABLE IF EXISTS merchants;
    DROP TABLE IF EXISTS users;
  `);
};
