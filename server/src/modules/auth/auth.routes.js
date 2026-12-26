import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  createUserWithAccount,
  findUserById,
  findUserByPhoneWithPassword,
  hashSecret,
  resetPasswordWithPin,
  verifySecret,
} from '../user/user.repository.js';
import {
  clearAuthCookie as clearCookie,
  requireAuth as authMiddleware,
  setAuthCookie as setCookie,
  signAuthToken as signJwt,
} from '../user/auth.js';

const PIN_RE = /^\d{4}$/;
const VPA_RE = /^[a-z0-9._-]{2,50}@turrantpe$/;

export function createAuthRouter({ dbPool, authRateLimitMax = 15 } = {}) {
  const router = Router();

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: authRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts. Please try again later.' },
  });

  router.post('/signup', authLimiter, async (req, res) => {
    const { fullName, phone, email, password, pin, vpa } = req.body || {};

    if (!fullName || typeof fullName !== 'string' || !fullName.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    if (!phone || typeof phone !== 'string' || !/^\d{10,15}$/.test(phone.trim())) {
      return res.status(400).json({ error: 'Valid phone number is required (10-15 digits)' });
    }
    if (typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
      return res.status(400).json({ error: 'UPI PIN must be a 4-digit number' });
    }
    const normalizedVpa = typeof vpa === 'string' ? vpa.trim().toLowerCase() : '';
    if (!VPA_RE.test(normalizedVpa)) {
      return res.status(400).json({ error: 'VPA must look like name@turrantpe' });
    }

    try {
      const [passwordHash, pinHash] = await Promise.all([
        hashSecret(password),
        hashSecret(pin),
      ]);

      const { user, account } = await createUserWithAccount(dbPool, {
        fullName: fullName.trim(),
        phone: phone.trim(),
        email: typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null,
        passwordHash,
        pinHash,
        vpa: normalizedVpa,
      });

      const token = signJwt({ userId: user.id });
      setCookie(res, token);
      return res.status(201).json({ user, account });
    } catch (error) {
      if (error.code === '23505') {
        return res.status(409).json({ error: 'Phone, email, or VPA is already registered' });
      }
      return res.status(500).json({ error: 'Failed to create account' });
    }
  });

  router.post('/login', authLimiter, async (req, res) => {
    const { phone, password } = req.body || {};

    if (!phone || typeof phone !== 'string' || !phone.trim()) {
      return res.status(400).json({ error: 'Phone number is required' });
    }
    if (typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Password is required' });
    }

    try {
      const record = await findUserByPhoneWithPassword(dbPool, phone.trim());
      if (!record || !(await verifySecret(password, record.password_hash))) {
        return res.status(401).json({ error: 'Invalid phone or password' });
      }

      const { password_hash: _ignored, ...user } = record;
      const token = signJwt({ userId: user.id });
      setCookie(res, token);
      return res.json({ user });
    } catch {
      return res.status(500).json({ error: 'Failed to log in' });
    }
  });

  router.post('/forgot-password', authLimiter, async (req, res) => {
    const { phone, pin, newPassword } = req.body || {};

    if (!phone || typeof phone !== 'string' || !/^\d{10,15}$/.test(phone.trim())) {
      return res.status(400).json({ error: 'Valid phone number is required (10-15 digits)' });
    }
    if (typeof pin !== 'string' || !PIN_RE.test(pin)) {
      return res.status(400).json({ error: 'UPI PIN must be a 4-digit number' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    try {
      const newPasswordHash = await hashSecret(newPassword);
      const result = await resetPasswordWithPin(dbPool, {
        phone: phone.trim(),
        pin,
        newPasswordHash,
      });

      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }

      return res.json({ ok: true, message: 'Password updated. You can now log in.' });
    } catch {
      return res.status(500).json({ error: 'Failed to reset password' });
    }
  });

  router.post('/logout', (_req, res) => {
    clearCookie(res);
    return res.json({ ok: true });
  });

  router.get('/me', authMiddleware, async (req, res) => {
    try {
      const user = await findUserById(dbPool, req.userId);
      if (!user) {
        clearCookie(res);
        return res.status(401).json({ error: 'Authentication required' });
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
          `SELECT m.id, m.owner_user_id, m.business_name, m.mcc, m.status,
                  m.api_key_prefix, m.webhook_url, m.created_at,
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

  return router;
}
