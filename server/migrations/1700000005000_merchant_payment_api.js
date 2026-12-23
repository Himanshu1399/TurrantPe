// Adds merchant API key/webhook credentials, payment_requests, and webhook_deliveries.

export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE merchants
      ADD COLUMN api_key_prefix TEXT,
      ADD COLUMN api_key_hash TEXT UNIQUE,
      ADD COLUMN webhook_url TEXT,
      ADD COLUMN webhook_secret TEXT;

    CREATE TABLE payment_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
      order_id TEXT NOT NULL,
      amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
      note TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PAID', 'EXPIRED', 'REFUNDED')),
      payment_id UUID REFERENCES payments(id),
      refund_payment_id UUID REFERENCES payments(id),
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_merchant_order_id UNIQUE (merchant_id, order_id)
    );

    CREATE INDEX idx_payment_requests_merchant ON payment_requests(merchant_id, created_at DESC);

    CREATE TABLE webhook_deliveries (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload JSONB NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'DELIVERED', 'FAILED')),
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS webhook_deliveries;
    DROP TABLE IF EXISTS payment_requests;
    ALTER TABLE merchants
      DROP COLUMN IF EXISTS webhook_secret,
      DROP COLUMN IF EXISTS webhook_url,
      DROP COLUMN IF EXISTS api_key_hash,
      DROP COLUMN IF EXISTS api_key_prefix;
  `);
};
