import { Router } from 'express';
import { requireAuth } from '../user/index.js';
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

  return router;
}
