import { Router } from 'express';
import { requireAuth } from '../user/index.js';
import { getChaosState, resetChaosState, setChaosState } from './chaos.js';

export function createChaosRouter() {
  const router = Router();
  router.use(requireAuth);

  router.get('/chaos', (_req, res) => {
    res.json({ chaos: getChaosState() });
  });

  router.post('/chaos', (req, res) => {
    const chaos = setChaosState(req.body || {});
    res.json({ chaos });
  });

  router.post('/chaos/reset', (_req, res) => {
    res.json({ chaos: resetChaosState() });
  });

  return router;
}
