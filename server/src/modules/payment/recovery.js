import {
  creditReceiverFromSuspense,
  reversePendingPayment,
} from './payment.repository.js';
import { getChaosState } from '../dev/chaos.js';

export async function recoverPendingPayments(
  dbPool,
  { staleAfterMs = 15000, nodeEnv = process.env.NODE_ENV } = {}
) {
  const { rows } = await dbPool.query(
    `SELECT id
     FROM payments
     WHERE status = 'PENDING'
       AND created_at <= NOW() - ($1::bigint * INTERVAL '1 millisecond')
     ORDER BY created_at ASC
     LIMIT 50`,
    [staleAfterMs]
  );

  let settled = 0;
  let reversed = 0;
  const chaos = nodeEnv !== 'production' ? getChaosState() : {};

  for (const row of rows) {
    try {
      if (chaos.creditBankFails) {
        const res = await reversePendingPayment(dbPool, row.id, 'Recovery job: Credit Bank down');
        if (!res.alreadyResolved) reversed += 1;
      } else {
        const res = await creditReceiverFromSuspense(dbPool, row.id);
        if (!res.alreadyResolved) settled += 1;
      }
    } catch {
      const res = await reversePendingPayment(dbPool, row.id, 'Recovery job reversal');
      if (!res.alreadyResolved) reversed += 1;
    }
  }

  return { scanned: rows.length, settled, reversed };
}

export function startRecoveryJob(
  dbPool,
  { intervalMs = 10000, staleAfterMs = 15000 } = {}
) {
  // Run immediately on startup to resolve any PENDING payments from before a restart
  recoverPendingPayments(dbPool, { staleAfterMs: 0 }).catch((err) => {
    console.error('Startup payment recovery error:', err.message);
  });

  const timer = setInterval(() => {
    recoverPendingPayments(dbPool, { staleAfterMs }).catch((err) => {
      console.error('Periodic payment recovery error:', err.message);
    });
  }, intervalMs);

  timer.unref();
  return () => clearInterval(timer);
}
