import { Router } from 'express';
import {
  createUser,
  findUserById,
  findUserByPhoneWithPin,
  hashPin,
  verifyPin,
} from './user.repository.js';
import { signAuthToken, verifyAuthToken } from './auth.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PIN_RE = /^\d{4}(\d{2})?$/;

export function createUserRouter({ dbPool }) {
  const router = Router();

  router.post('/', async (req, res) => {
    const { fullName, phone, email, pin } = req.body || {};

    if (!fullName || typeof fullName !== 'string' || !fullName.trim()) {
      return res.status(400).json({ error: 'fullName is required' });
    }
    if (!phone || typeof phone !== 'string' || !phone.trim()) {
      return res.status(400).json({ error: 'phone is required' });
    }
    if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
      return res.status(400).json({ error: 'pin must be a 4 or 6 digit string' });
    }

    try {
      const user = await createUser(dbPool, {
        fullName: fullName.trim(),
        phone: phone.trim(),
        email: typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null,
        pinHash: hashPin(pin),
      });
      const token = signAuthToken({ userId: user.id });
      return res.status(201).json({ user, token });
    } catch (error) {
      if (error.code === '23505') {
        return res.status(409).json({ error: 'Phone or email already registered' });
      }
      return res.status(500).json({ error: 'Failed to create user' });
    }
  });

  router.post('/login', async (req, res) => {
    const { phone, pin } = req.body || {};
    if (!phone || typeof phone !== 'string' || !phone.trim()) {
      return res.status(400).json({ error: 'phone is required' });
    }
    if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
      return res.status(400).json({ error: 'pin must be a 4 or 6 digit string' });
    }

    try {
      const record = await findUserByPhoneWithPin(dbPool, phone.trim());
      if (!record || !verifyPin(pin, record.pin_hash)) {
        return res.status(401).json({ error: 'Invalid phone or PIN' });
      }

      const { pin_hash: _ignored, ...user } = record;
      const token = signAuthToken({ userId: user.id });
      return res.json({ user, token });
    } catch {
      return res.status(500).json({ error: 'Failed to log in' });
    }
  });

  router.get('/me', async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const claims = verifyAuthToken(token);
    if (!claims?.userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      const user = await findUserById(dbPool, claims.userId);
      if (!user) {
        return res.status(401).json({ error: 'User not found' });
      }

      const [accountsRes, merchantsRes] = await Promise.all([
        dbPool.query(
          `SELECT id, user_id, merchant_id, vpa, account_type, balance_paise, status, created_at
           FROM accounts
           WHERE user_id = $1
           ORDER BY created_at DESC`,
          [user.id]
        ),
        dbPool.query(
          `SELECT m.id, m.owner_user_id, m.business_name, m.mcc, m.status, m.created_at,
                  a.id AS account_id, a.vpa, a.balance_paise
           FROM merchants m
           LEFT JOIN accounts a ON a.merchant_id = m.id
           WHERE m.owner_user_id = $1
           ORDER BY m.created_at DESC`,
          [user.id]
        ),
      ]);

      return res.json({
        user,
        accounts: accountsRes.rows,
        merchants: merchantsRes.rows,
      });
    } catch {
      return res.status(500).json({ error: 'Failed to load profile' });
    }
  });

  router.get('/:id', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid user id' });
    }

    try {
      const user = await findUserById(dbPool, req.params.id);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      return res.json({ user });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch user' });
    }
  });

  return router;
}
