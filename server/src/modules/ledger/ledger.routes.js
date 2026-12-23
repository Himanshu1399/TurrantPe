import { Router } from 'express';
import { requireAuth } from '../user/index.js';
import { isAccountOwnedByUser } from '../account/account.repository.js';
import { listLedgerByAccountId, listLedgerByPaymentId } from './ledger.repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLedgerRouter({ dbPool }) {
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (req, res) => {
    const { accountId, paymentId } = req.query;

    try {
      if (typeof paymentId === 'string' && UUID_RE.test(paymentId)) {
        const payRes = await dbPool.query(
          `SELECT from_account_id, to_account_id FROM payments WHERE id = $1`,
          [paymentId]
        );
        const payment = payRes.rows[0];
        if (!payment) {
          return res.status(404).json({ error: 'Payment not found' });
        }
        const [ownsFrom, ownsTo] = await Promise.all([
          isAccountOwnedByUser(dbPool, payment.from_account_id, req.userId),
          isAccountOwnedByUser(dbPool, payment.to_account_id, req.userId),
        ]);
        if (!ownsFrom && !ownsTo) {
          return res.status(403).json({ error: 'Access denied' });
        }

        const entries = await listLedgerByPaymentId(dbPool, paymentId);
        return res.json({ entries });
      }

      if (typeof accountId === 'string' && UUID_RE.test(accountId)) {
        const owned = await isAccountOwnedByUser(dbPool, accountId, req.userId);
        if (!owned) {
          return res.status(403).json({ error: 'Access denied' });
        }
        const entries = await listLedgerByAccountId(dbPool, accountId);
        return res.json({ entries });
      }

      return res.status(400).json({ error: 'Provide a valid accountId or paymentId query parameter' });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch ledger entries' });
    }
  });

  return router;
}
