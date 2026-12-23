import { Router } from 'express';
import { requireAuth } from '../user/index.js';
import { validateWebhookUrl } from './urlSafety.js';
import {
  createMerchantWithAccount,
  findMerchantById,
  generateMerchantCredentials,
  listMerchants,
  MerchantError,
} from './merchant.repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VPA_RE = /^[a-z0-9._-]{2,50}@turrantpe$/;

export function createMerchantRouter({ dbPool, nodeEnv = process.env.NODE_ENV } = {}) {
  const router = Router();
  router.use(requireAuth);

  router.post('/', async (req, res) => {
    const { businessName, mcc, vpa } = req.body || {};

    if (!businessName || typeof businessName !== 'string' || !businessName.trim()) {
      return res.status(400).json({ error: 'businessName is required' });
    }
    const normalizedVpa = typeof vpa === 'string' ? vpa.trim().toLowerCase() : '';
    if (!VPA_RE.test(normalizedVpa)) {
      return res.status(400).json({ error: 'vpa must look like shop@turrantpe' });
    }

    try {
      const result = await createMerchantWithAccount(dbPool, {
        ownerUserId: req.userId,
        businessName: businessName.trim(),
        mcc: typeof mcc === 'string' && mcc.trim() ? mcc.trim() : null,
        vpa: normalizedVpa,
      });
      return res.status(201).json(result);
    } catch (error) {
      if (error instanceof MerchantError) {
        return res.status(error.status).json({ error: error.message });
      }
      if (error.code === '23505') {
        return res.status(409).json({ error: 'VPA is already taken' });
      }
      return res.status(500).json({ error: 'Failed to create merchant' });
    }
  });

  router.get('/', async (req, res) => {
    try {
      const merchants = await listMerchants(dbPool, { ownerUserId: req.userId });
      return res.json({ merchants });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch merchants' });
    }
  });

  router.get('/:id', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid merchant id' });
    }

    try {
      const merchant = await findMerchantById(dbPool, req.params.id);
      if (!merchant) {
        return res.status(404).json({ error: 'Merchant not found' });
      }
      if (merchant.owner_user_id !== req.userId) {
        return res.status(403).json({ error: 'Access denied' });
      }
      return res.json({ merchant });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch merchant' });
    }
  });

  router.post('/:id/credentials', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid merchant id' });
    }
    const { webhookUrl, redirectUrl } = req.body || {};

    let safeWebhookUrl = null;
    if (typeof webhookUrl === 'string' && webhookUrl.trim()) {
      const check = validateWebhookUrl(webhookUrl.trim(), { nodeEnv });
      if (!check.valid) {
        return res.status(400).json({ error: check.error });
      }
      safeWebhookUrl = check.url;
    }

    let safeRedirectUrl = null;
    if (typeof redirectUrl === 'string' && redirectUrl.trim()) {
      const check = validateWebhookUrl(redirectUrl.trim(), { nodeEnv });
      if (!check.valid) {
        return res.status(400).json({ error: check.error.replace('Webhook URL', 'redirectUrl') });
      }
      safeRedirectUrl = check.url;
    }

    try {
      const credentials = await generateMerchantCredentials(dbPool, {
        merchantId: req.params.id,
        ownerUserId: req.userId,
        webhookUrl: safeWebhookUrl,
        redirectUrl: safeRedirectUrl,
      });
      return res.json({ credentials });
    } catch (error) {
      if (error instanceof MerchantError) {
        return res.status(error.status).json({ error: error.message });
      }
      return res.status(500).json({ error: 'Failed to generate credentials' });
    }
  });

  return router;
}
