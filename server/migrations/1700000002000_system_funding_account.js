// Adds SYSTEM funding account support so opening balances and test credits
// are backed by double-entry ledger records (DEBIT from SYSTEM, CREDIT to account).

export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE accounts
      ADD COLUMN account_type TEXT NOT NULL DEFAULT 'STANDARD'
      CHECK (account_type IN ('STANDARD', 'SYSTEM'));

    ALTER TABLE accounts DROP CONSTRAINT chk_account_owner;
    ALTER TABLE accounts ADD CONSTRAINT chk_account_owner CHECK (
      (account_type = 'SYSTEM' AND user_id IS NULL AND merchant_id IS NULL) OR
      (account_type = 'STANDARD' AND (
        (user_id IS NOT NULL AND merchant_id IS NULL) OR
        (user_id IS NULL AND merchant_id IS NOT NULL)
      ))
    );

    ALTER TABLE accounts DROP CONSTRAINT accounts_balance_paise_check;
    ALTER TABLE accounts ADD CONSTRAINT chk_balance_non_negative_for_standard CHECK (
      account_type = 'SYSTEM' OR balance_paise >= 0
    );

    ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_balance_after_paise_check;

    INSERT INTO accounts (account_type, vpa, balance_paise, status)
    VALUES ('SYSTEM', 'system@turrantpe', 0, 'ACTIVE')
    ON CONFLICT (vpa) DO NOTHING;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DELETE FROM accounts WHERE account_type = 'SYSTEM';

    ALTER TABLE ledger_entries
      ADD CONSTRAINT ledger_entries_balance_after_paise_check CHECK (balance_after_paise >= 0);

    ALTER TABLE accounts DROP CONSTRAINT chk_balance_non_negative_for_standard;
    ALTER TABLE accounts ADD CONSTRAINT accounts_balance_paise_check CHECK (balance_paise >= 0);

    ALTER TABLE accounts DROP CONSTRAINT chk_account_owner;
    ALTER TABLE accounts ADD CONSTRAINT chk_account_owner CHECK (
      (user_id IS NOT NULL AND merchant_id IS NULL) OR
      (user_id IS NULL AND merchant_id IS NOT NULL)
    );

    ALTER TABLE accounts DROP COLUMN account_type;
  `);
};
