import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { pool as defaultPool } from './db/pool.js';
import { getJwtSecret, requireAuth } from './modules/user/index.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createAccountRouter } from './modules/account/index.js';
import { createPaymentRouter } from './modules/payment/index.js';
import { createLedgerRouter } from './modules/ledger/index.js';
import { createMerchantRouter } from './modules/merchant/index.js';
import { createMerchantApiRouter } from './modules/merchant/merchantApi.routes.js';
import { createCheckoutRouter } from './modules/merchant/checkout.routes.js';
import { createChaosRouter } from './modules/dev/chaos.routes.js';
import { subscribeUserEvents } from './modules/events/realtime.js';

export function createApp({
  dbPool = defaultPool,
  nodeEnv = process.env.NODE_ENV || 'development',
  enableChaos = process.env.ENABLE_CHAOS === 'true',
  authRateLimitMax = 15,
  onStopAfterDebit,
} = {}) {
  getJwtSecret();
  const app = express();

  app.use(
    cors({
      origin: process.env.CLIENT_ORIGIN || 'http://localhost:5173',
      credentials: true,
    })
  );
  app.use(cookieParser());
  app.use(express.json());

  app.get('/health', async (_req, res) => {
    try {
      await dbPool.query('SELECT 1');
      res.status(200).json({
        status: 'ok',
        database: 'connected',
      });
    } catch (error) {
      res.status(503).json({
        status: 'error',
        database: 'disconnected',
        message: error.message,
      });
    }
  });

  app.use('/api/auth', createAuthRouter({ dbPool, authRateLimitMax }));
  app.use('/api/accounts', createAccountRouter({ dbPool }));
  app.use('/api/payments', createPaymentRouter({ dbPool, enableChaos, onStopAfterDebit }));
  app.use('/api/ledger', createLedgerRouter({ dbPool }));
  app.use('/api/merchants', createMerchantRouter({ dbPool, nodeEnv }));
  app.use('/api/merchant', createMerchantApiRouter({ dbPool, nodeEnv }));
  app.use('/api/checkout', createCheckoutRouter({ dbPool, enableChaos, onStopAfterDebit }));

  app.get('/api/events', requireAuth, (req, res) => {
    const cleanup = subscribeUserEvents(req.userId, res);
    req.on('close', cleanup);
  });

  if (enableChaos) {
    app.use('/api/dev', createChaosRouter());
  }

  return app;
}
