// Adds password_hash and UPI PIN lockout tracking to users.

export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE users
      ADD COLUMN password_hash TEXT NOT NULL DEFAULT '',
      ADD COLUMN pin_failed_attempts INT NOT NULL DEFAULT 0 CHECK (pin_failed_attempts >= 0),
      ADD COLUMN pin_locked_until TIMESTAMPTZ;

    ALTER TABLE users
      ALTER COLUMN password_hash DROP DEFAULT;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    ALTER TABLE users
      DROP COLUMN IF EXISTS pin_locked_until,
      DROP COLUMN IF EXISTS pin_failed_attempts,
      DROP COLUMN IF EXISTS password_hash;
  `);
};
