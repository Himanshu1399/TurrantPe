import {
  creditReceiverFromSuspense,
  reversePendingPayment,
} from './payment.repository.js';
import { getChaosState } from '../dev/chaos.js';
import { deliverWebhook, retryPendingWebhooks } from '../merchant/webhooks.js';

async function syncPaymentRequestAndWebhook(dbPool, payment) {
  if (!payment || payment.status !== 'SUCCESS' || !payment.idempotency_key) {
    return;
  }

  const checkoutMatch = payment.idempotency_key.match(/^checkout:([0-9a-f-]{36})/i);
  if (checkoutMatch) {
    const requestId = checkoutMatch[1];
    const prRes = await dbPool.query(
      `UPDATE payment_requests
       SET status = 'PAID', payment_id = $1, updated_at = NOW()
       WHERE id = $2 AND status IN ('PENDING', 'PROCESSING')
       RETURNING id, merchant_id, order_id, amount_paise, status, payment_id`,
      [payment.id, requestId]
    );
    const pr = prRes.rows[0];
    if (pr) {
      const mRes = await dbPool.query(
        `SELECT id, webhook_url, webhook_secret FROM merchants WHERE id = $1`,
        [pr.merchant_id]
      );
      if (mRes.rows[0]) {
        await deliverWebhook(dbPool, {
          merchant: mRes.rows[0],
          eventType: 'payment.succeeded',
          data: {
            paymentRequestId: pr.id,
            orderId: pr.order_id,
            amountPaise: Number(pr.amount_paise),
            status: pr.status,
            paymentId: payment.id,
          },
        });
      }
    }
    return;
  }

  const refundMatch = payment.idempotency_key.match(/^refund:([0-9a-f-]{36})/i);
  if (refundMatch) {
    const requestId = refundMatch[1];
    const prRes = await dbPool.query(
      `UPDATE payment_requests
       SET status = 'REFUNDED', refund_payment_id = $1, updated_at = NOW()
       WHERE id = $2 AND status = 'PAID'
       RETURNING id, merchant_id, order_id, amount_paise, status, payment_id, refund_payment_id`,
      [payment.id, requestId]
    );
    const pr = prRes.rows[0];
    if (pr) {
      const mRes = await dbPool.query(
        `SELECT id, webhook_url, webhook_secret FROM merchants WHERE id = $1`,
        [pr.merchant_id]
      );
      if (mRes.rows[0]) {
        await deliverWebhook(dbPool, {
          merchant: mRes.rows[0],
          eventType: 'payment.refunded',
          data: {
            paymentRequestId: pr.id,
            orderId: pr.order_id,
            amountPaise: Number(pr.amount_paise),
            status: pr.status,
            paymentId: pr.payment_id,
            refundPaymentId: pr.refund_payment_id,
          },
        });
      }
    }
  }
}

export async function recoverPendingPayments(
  dbPool,
  { staleAfterMs = 15000, enableChaos = process.env.ENABLE_CHAOS === 'true' } = {}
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
  const chaos = enableChaos ? getChaosState() : {};

  for (const row of rows) {
    try {
      if (chaos.creditBankFails) {
        const res = await reversePendingPayment(dbPool, row.id, 'Recovery job: Credit Bank down');
        if (!res.alreadyResolved) reversed += 1;
      } else {
        const res = await creditReceiverFromSuspense(dbPool, row.id);
        if (!res.alreadyResolved) {
          settled += 1;
          await syncPaymentRequestAndWebhook(dbPool, res.payment);
        }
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
  // Run immediately on startup to resolve any PENDING payments & webhooks from before a restart
  recoverPendingPayments(dbPool, { staleAfterMs: 0 }).catch((err) => {
    console.error('Startup payment recovery error:', err.message);
  });
  retryPendingWebhooks(dbPool).catch((err) => {
    console.error('Startup webhook retry error:', err.message);
  });

  const timer = setInterval(() => {
    recoverPendingPayments(dbPool, { staleAfterMs }).catch((err) => {
      console.error('Periodic payment recovery error:', err.message);
    });
    retryPendingWebhooks(dbPool).catch((err) => {
      console.error('Periodic webhook retry error:', err.message);
    });
  }, intervalMs);

  timer.unref();
  return () => clearInterval(timer);
}
