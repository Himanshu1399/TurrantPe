import { Router } from 'express';
import { validateRedirectUrl } from './urlSafety.js';
import {
  createPaymentRequest,
  findMerchantByApiKey,
  findPaymentRequestByOrderId,
  MerchantError,
  refundPaymentRequest,
} from './merchant.repository.js';

export function createMerchantApiRouter({ dbPool, nodeEnv = process.env.NODE_ENV } = {}) {
  const router = Router();

  // Authenticate merchant using x-api-key header
  router.use(async (req, res, next) => {
    const apiKey = req.headers['x-api-key'];
    if (!apiKey || typeof apiKey !== 'string') {
      return res.status(401).json({ error: 'x-api-key header is required' });
    }
    try {
      const merchant = await findMerchantByApiKey(dbPool, apiKey);
      if (!merchant) {
        return res.status(401).json({ error: 'Invalid merchant API key' });
      }
      req.merchant = merchant;
      return next();
    } catch {
      return res.status(500).json({ error: 'Failed to authenticate merchant' });
    }
  });

  router.post('/payment-requests', async (req, res) => {
    const { orderId, amountPaise, expiresInSeconds = 900, note, redirectUrl } = req.body || {};

    if (!orderId || typeof orderId !== 'string' || !orderId.trim()) {
      return res.status(400).json({ error: 'orderId is required' });
    }
    if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: 'amountPaise must be a positive integer' });
    }
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds <= 0 || expiresInSeconds > 86400) {
      return res.status(400).json({ error: 'expiresInSeconds must be between 1 and 86400' });
    }

    let safeRedirectUrl = null;
    if (typeof redirectUrl === 'string' && redirectUrl.trim()) {
      const check = validateRedirectUrl(redirectUrl.trim(), { merchant: req.merchant, nodeEnv });
      if (!check.valid) {
        return res.status(400).json({ error: check.error });
      }
      safeRedirectUrl = check.url;
    }

    try {
      const paymentRequest = await createPaymentRequest(dbPool, {
        merchantId: req.merchant.id,
        orderId: orderId.trim(),
        amountPaise,
        expiresInSeconds,
        note: typeof note === 'string' && note.trim() ? note.trim() : null,
        redirectUrl: safeRedirectUrl,
      });

      const clientOrigin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
      return res.status(201).json({
        paymentRequest,
        checkoutUrl: `${clientOrigin}/checkout/${paymentRequest.id}`,
      });
    } catch (error) {
      if (error instanceof MerchantError) {
        return res.status(error.status).json({ error: error.message });
      }
      return res.status(500).json({ error: 'Failed to create payment request' });
    }
  });

  router.get('/payment-requests/:orderId', async (req, res) => {
    try {
      const paymentRequest = await findPaymentRequestByOrderId(dbPool, {
        merchantId: req.merchant.id,
        orderId: req.params.orderId,
      });
      if (!paymentRequest) {
        return res.status(404).json({ error: 'Payment request not found' });
      }
      return res.json({ paymentRequest });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch payment request' });
    }
  });

  router.post('/payment-requests/:orderId/refund', async (req, res) => {
    try {
      const result = await refundPaymentRequest(dbPool, {
        merchant: req.merchant,
        orderId: req.params.orderId,
      });
      return res.json(result);
    } catch (error) {
      if (error instanceof MerchantError) {
        return res.status(error.status).json({ error: error.message });
      }
      return res.status(500).json({ error: 'Refund failed' });
    }
  });

  return router;
}
