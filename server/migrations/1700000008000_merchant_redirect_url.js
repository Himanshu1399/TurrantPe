// Adds redirect_url to merchants and payment_requests for safe merchant-registered checkout redirects.

export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE merchants ADD COLUMN redirect_url TEXT;
    ALTER TABLE payment_requests ADD COLUMN redirect_url TEXT;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    ALTER TABLE payment_requests DROP COLUMN IF EXISTS redirect_url;
    ALTER TABLE merchants DROP COLUMN IF EXISTS redirect_url;
  `);
};
