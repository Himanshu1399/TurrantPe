import { Router } from 'express';
import { requireAuth } from '../user/index.js';
import { PaymentError } from '../payment/payment.repository.js';
import {
  approveCheckoutRequest,
  findPaymentRequestForCheckout,
  MerchantError,
} from './merchant.repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_RE = /^\d{4}$/;

export function createCheckoutRouter({
  dbPool,
  enableChaos = process.env.ENABLE_CHAOS === 'true',
  onStopAfterDebit,
} = {}) {
  const router = Router();
  router.use(requireAuth);

  router.get('/:requestId', async (req, res) => {
    if (!UUID_RE.test(req.params.requestId)) {
      return res.status(400).json({ error: 'Invalid payment request id' });
    }

    try {
      const pr = await findPaymentRequestForCheckout(dbPool, req.params.requestId);
      if (!pr) {
        return res.status(404).json({ error: 'Payment request not found' });
      }
      return res.json({
        checkout: {
          id: pr.id,
          orderId: pr.order_id,
          amountPaise: pr.amount_paise,
          note: pr.note,
          redirectUrl: pr.redirect_url || null,
          status: pr.status,
          expiresAt: pr.expires_at,
          businessName: pr.business_name,
          merchantVpa: pr.merchant_vpa,
        },
      });
    } catch {
      return res.status(500).json({ error: 'Failed to load checkout' });
    }
  });

  router.post('/:requestId/approve', async (req, res) => {
    if (!UUID_RE.test(req.params.requestId)) {
      return res.status(400).json({ error: 'Invalid payment request id' });
    }

    const { fromAccountId, pin } = req.body || {};
    if (fromAccountId !== undefined && (typeof fromAccountId !== 'string' || !UUID_RE.test(fromAccountId))) {
      return res.status(400).json({ error: 'Invalid fromAccountId' });
    }
    if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
      return res.status(400).json({ error: 'UPI PIN must be a 4-digit number' });
    }

    try {
      const result = await approveCheckoutRequest(dbPool, {
        requestId: req.params.requestId,
        userId: req.userId,
        fromAccountId,
        pin,
        enableChaos,
        onStopAfterDebit,
      });
      return res.json(result);
    } catch (error) {
      if (error instanceof MerchantError || error instanceof PaymentError) {
        return res.status(error.status).json({ error: error.message });
      }
      return res.status(500).json({ error: 'Checkout approval failed' });
    }
  });

  return router;
}
