// Adds PROCESSING status to payment_requests to serialize concurrent checkout approvals.

export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE payment_requests DROP CONSTRAINT payment_requests_status_check;
    ALTER TABLE payment_requests ADD CONSTRAINT payment_requests_status_check
      CHECK (status IN ('PENDING', 'PROCESSING', 'PAID', 'EXPIRED', 'REFUNDED'));
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    UPDATE payment_requests SET status = 'PENDING' WHERE status = 'PROCESSING';
    ALTER TABLE payment_requests DROP CONSTRAINT payment_requests_status_check;
    ALTER TABLE payment_requests ADD CONSTRAINT payment_requests_status_check
      CHECK (status IN ('PENDING', 'PAID', 'EXPIRED', 'REFUNDED'));
  `);
};
