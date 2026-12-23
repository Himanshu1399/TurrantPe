import { Router } from 'express';
import { requireAuth } from '../user/index.js';
import { isAccountOwnedByUser } from '../account/account.repository.js';
import {
  executePayment,
  findPaymentById,
  getPaymentTrail,
  listPaymentsByAccountId,
  PaymentError,
} from './payment.repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VPA_RE = /^[a-z0-9._-]{2,50}@turrantpe$/;
const PIN_RE = /^\d{4}$/;

export function createPaymentRouter({
  dbPool,
  enableChaos = process.env.ENABLE_CHAOS === 'true',
  onStopAfterDebit,
} = {}) {
  const router = Router();
  router.use(requireAuth);

  router.post('/', async (req, res) => {
    const { idempotencyKey, fromAccountId, toVpa, amountPaise, pin, note } = req.body || {};

    if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      return res.status(400).json({ error: 'idempotencyKey is required' });
    }
    if (/^(checkout|refund):/i.test(idempotencyKey.trim())) {
      return res.status(400).json({
        error: 'idempotencyKey cannot use reserved prefixes checkout: or refund:',
      });
    }
    if (fromAccountId !== undefined && (typeof fromAccountId !== 'string' || !UUID_RE.test(fromAccountId))) {
      return res.status(400).json({ error: 'Invalid fromAccountId' });
    }
    const normalizedTo = typeof toVpa === 'string' ? toVpa.trim().toLowerCase() : '';
    if (!VPA_RE.test(normalizedTo)) {
      return res.status(400).json({ error: 'Valid toVpa is required' });
    }
    if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: 'amountPaise must be a positive integer' });
    }
    if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
      return res.status(400).json({ error: 'UPI PIN must be a 4-digit number' });
    }

    try {
      const result = await executePayment(dbPool, {
        idempotencyKey: idempotencyKey.trim(),
        userId: req.userId,
        fromAccountId,
        toVpa: normalizedTo,
        amountPaise,
        pin,
        note: typeof note === 'string' && note.trim() ? note.trim() : null,
        enableChaos,
        onStopAfterDebit,
      });

      return res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (error) {
      if (error instanceof PaymentError) {
        return res.status(error.status).json({
          error: error.message,
          ...(error.payment ? { payment: error.payment } : {}),
        });
      }
      return res.status(500).json({ error: 'Payment failed' });
    }
  });

  router.get('/', async (req, res) => {
    const { accountId } = req.query;
    if (typeof accountId !== 'string' || !UUID_RE.test(accountId)) {
      return res.status(400).json({ error: 'Provide a valid accountId query parameter' });
    }

    try {
      const owned = await isAccountOwnedByUser(dbPool, accountId, req.userId);
      if (!owned) {
        return res.status(403).json({ error: 'Access denied' });
      }
      const payments = await listPaymentsByAccountId(dbPool, accountId);
      return res.json({ payments });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch payments' });
    }
  });

  router.get('/:id/trail', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid payment id' });
    }

    try {
      const trail = await getPaymentTrail(dbPool, req.params.id);
      if (!trail) {
        return res.status(404).json({ error: 'Payment not found' });
      }
      const [ownsFrom, ownsTo] = await Promise.all([
        isAccountOwnedByUser(dbPool, trail.payment.from_account_id, req.userId),
        isAccountOwnedByUser(dbPool, trail.payment.to_account_id, req.userId),
      ]);
      if (!ownsFrom && !ownsTo) {
        return res.status(403).json({ error: 'Access denied' });
      }
      return res.json(trail);
    } catch {
      return res.status(500).json({ error: 'Failed to fetch payment trail' });
    }
  });

  router.get('/:id', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid payment id' });
    }

    try {
      const payment = await findPaymentById(dbPool, req.params.id);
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
      return res.json({ payment });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch payment' });
    }
  });

  return router;
}
