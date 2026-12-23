import { Router } from 'express';
import { requireAuth, verifySecret } from '../user/index.js';
import {
  createUserAccount,
  creditAccountBalance,
  findAccountById,
  isAccountOwnedByUser,
  listAccountsByUserId,
  listDirectoryVpas,
} from './account.repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VPA_RE = /^[a-z0-9._-]{2,50}@turrantpe$/;
const MAX_DEPOSIT_PAISE = 1_000_000; // ₹10,000 cap per test deposit

export function createAccountRouter({ dbPool }) {
  const router = Router();
  router.use(requireAuth);

  router.post('/', async (req, res) => {
    const { vpa } = req.body || {};
    const normalizedVpa = typeof vpa === 'string' ? vpa.trim().toLowerCase() : '';
    if (!VPA_RE.test(normalizedVpa)) {
      return res.status(400).json({ error: 'vpa must look like name@turrantpe' });
    }

    try {
      const account = await createUserAccount(dbPool, {
        userId: req.userId,
        vpa: normalizedVpa,
        initialBalancePaise: 0,
      });
      return res.status(201).json({ account });
    } catch (error) {
      if (error.code === '23505') {
        return res.status(409).json({ error: 'VPA is already taken' });
      }
      return res.status(500).json({ error: 'Failed to create account' });
    }
  });

  router.get('/', async (req, res) => {
    try {
      const accounts = await listAccountsByUserId(dbPool, req.userId);
      return res.json({ accounts });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch accounts' });
    }
  });

  router.get('/directory', async (req, res) => {
    try {
      const directory = await listDirectoryVpas(dbPool, req.userId);
      return res.json({ directory });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch VPA directory' });
    }
  });

  router.get('/:id', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid account id' });
    }

    try {
      const owned = await isAccountOwnedByUser(dbPool, req.params.id, req.userId);
      if (!owned) {
        return res.status(403).json({ error: 'Access denied' });
      }

      const account = await findAccountById(dbPool, req.params.id);
      if (!account) {
        return res.status(404).json({ error: 'Account not found' });
      }
      return res.json({ account });
    } catch {
      return res.status(500).json({ error: 'Failed to fetch account' });
    }
  });

  // Deposit simulated funds into an owned account (backed by SYSTEM debit in ledger)
  router.post('/:id/deposit', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid account id' });
    }
    const { amountPaise } = req.body || {};
    if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: 'amountPaise must be a positive integer' });
    }
    if (amountPaise > MAX_DEPOSIT_PAISE) {
      return res.status(400).json({ error: 'Maximum test deposit per request is ₹10,000' });
    }

    try {
      const owned = await isAccountOwnedByUser(dbPool, req.params.id, req.userId);
      if (!owned) {
        return res.status(403).json({ error: 'You do not own this account' });
      }

      const account = await creditAccountBalance(dbPool, {
        accountId: req.params.id,
        amountPaise,
      });
      if (!account) {
        return res.status(404).json({ error: 'Active account not found' });
      }
      return res.json({ account });
    } catch {
      return res.status(500).json({ error: 'Failed to deposit funds' });
    }
  });

  // Verify 4-digit UPI PIN before revealing account balance
  router.post('/:id/check-balance', async (req, res) => {
    if (!UUID_RE.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid account id' });
    }
    const { pin } = req.body || {};
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) {
      return res.status(400).json({ error: 'UPI PIN must be a 4-digit number' });
    }

    try {
      const owned = await isAccountOwnedByUser(dbPool, req.params.id, req.userId);
      if (!owned) {
        return res.status(403).json({ error: 'You do not own this account' });
      }

      const userRes = await dbPool.query(
        `SELECT id, pin_hash, pin_failed_attempts, pin_locked_until FROM users WHERE id = $1`,
        [req.userId]
      );
      const user = userRes.rows[0];
      if (!user) {
        return res.status(401).json({ error: 'User not found' });
      }
      if (user.pin_locked_until && new Date(user.pin_locked_until) > new Date()) {
        return res.status(423).json({
          error: 'UPI PIN is locked for 15 minutes due to 3 wrong attempts',
        });
      }

      const pinValid = await verifySecret(pin, user.pin_hash);
      if (!pinValid) {
        const lockRes = await dbPool.query(
          `UPDATE users
           SET pin_failed_attempts = CASE
                 WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= NOW() THEN 1
                 ELSE pin_failed_attempts + 1
               END,
               pin_locked_until = CASE
                 WHEN (CASE WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= NOW() THEN 1 ELSE pin_failed_attempts + 1 END) >= 3
                   THEN NOW() + INTERVAL '15 minutes'
                 ELSE NULL
               END
           WHERE id = $1
           RETURNING pin_failed_attempts`,
          [req.userId]
        );
        const attempts = lockRes.rows[0]?.pin_failed_attempts || 1;
        if (attempts >= 3) {
          return res.status(423).json({
            error: 'UPI PIN locked for 15 minutes after 3 wrong attempts',
          });
        }
        return res.status(401).json({ error: `Invalid UPI PIN (${attempts}/3 attempts)` });
      }

      if (user.pin_failed_attempts > 0 || user.pin_locked_until) {
        await dbPool.query(
          `UPDATE users SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1`,
          [req.userId]
        );
      }

      const account = await findAccountById(dbPool, req.params.id);
      if (!account) {
        return res.status(404).json({ error: 'Account not found' });
      }

      return res.json({
        accountId: account.id,
        vpa: account.vpa,
        balancePaise: account.balance_paise,
      });
    } catch {
      return res.status(500).json({ error: 'Failed to check balance' });
    }
  });

  return router;
}
