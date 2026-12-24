import {
  creditReceiverFromSuspense,
  reversePendingPayment,
} from './payment.repository.js';
import { getChaosState } from '../dev/chaos.js';
import { deliverWebhook, retryPendingWebhooks } from '../merchant/webhooks.js';

async function sendMerchantWebhook(dbPool, merchantId, eventType, data) {
  const mRes = await dbPool.query(
    `SELECT id, webhook_url, webhook_secret FROM merchants WHERE id = $1`,
    [merchantId]
  );
  if (mRes.rows[0]) {
    await deliverWebhook(dbPool, {
      merchant: mRes.rows[0],
      eventType,
      data,
    });
  }
}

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
      await sendMerchantWebhook(dbPool, pr.merchant_id, 'payment.succeeded', {
        paymentRequestId: pr.id,
        orderId: pr.order_id,
        amountPaise: Number(pr.amount_paise),
        status: pr.status,
        paymentId: payment.id,
      });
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
      await sendMerchantWebhook(dbPool, pr.merchant_id, 'payment.refunded', {
        paymentRequestId: pr.id,
        orderId: pr.order_id,
        amountPaise: Number(pr.amount_paise),
        status: pr.status,
        paymentId: pr.payment_id,
        refundPaymentId: pr.refund_payment_id,
      });
    }
  }
}

async function releaseProcessingOnReversal(dbPool, payment) {
  if (!payment?.idempotency_key) return;
  const checkoutMatch = payment.idempotency_key.match(/^checkout:([0-9a-f-]{36})/i);
  if (!checkoutMatch) return;
  await dbPool.query(
    `UPDATE payment_requests
     SET status = CASE WHEN expires_at <= NOW() THEN 'EXPIRED' ELSE 'PENDING' END,
         updated_at = NOW()
     WHERE id = $1 AND status = 'PROCESSING'`,
    [checkoutMatch[1]]
  );
}

export async function recoverStaleProcessingRequests(
  dbPool,
  { staleAfterMs = 15000 } = {}
) {
  const { rows } = await dbPool.query(
    `SELECT id
     FROM payment_requests
     WHERE status = 'PROCESSING'
       AND updated_at <= NOW() - ($1::bigint * INTERVAL '1 millisecond')
     ORDER BY updated_at ASC
     LIMIT 50`,
    [staleAfterMs]
  );

  let updated = 0;

  for (const row of rows) {
    const client = await dbPool.connect();
    let webhookToSend = null;

    try {
      await client.query('BEGIN');

      const prRes = await client.query(
        `SELECT id, merchant_id, order_id, amount_paise, status, expires_at
         FROM payment_requests
         WHERE id = $1
           AND status = 'PROCESSING'
           AND updated_at <= NOW() - ($2::bigint * INTERVAL '1 millisecond')
         FOR UPDATE SKIP LOCKED`,
        [row.id, staleAfterMs]
      );
      const pr = prRes.rows[0];
      if (!pr) {
        await client.query('COMMIT');
        continue;
      }

      const payRes = await client.query(
        `SELECT id, status
         FROM payments
         WHERE idempotency_key LIKE $1
         ORDER BY created_at DESC`,
        [`checkout:${pr.id}%`]
      );

      const successPay = payRes.rows.find((p) => p.status === 'SUCCESS');
      const pendingPay = payRes.rows.find((p) => p.status === 'PENDING');

      if (successPay) {
        await client.query(
          `UPDATE payment_requests
           SET status = 'PAID', payment_id = $1, updated_at = NOW()
           WHERE id = $2`,
          [successPay.id, pr.id]
        );
        webhookToSend = {
          merchantId: pr.merchant_id,
          eventType: 'payment.succeeded',
          data: {
            paymentRequestId: pr.id,
            orderId: pr.order_id,
            amountPaise: Number(pr.amount_paise),
            status: 'PAID',
            paymentId: successPay.id,
          },
        };
        updated += 1;
      } else if (pendingPay) {
        // Leave in PROCESSING until the PENDING payment itself is resolved
      } else {
        await client.query(
          `UPDATE payment_requests
           SET status = CASE WHEN expires_at <= NOW() THEN 'EXPIRED' ELSE 'PENDING' END,
               updated_at = NOW()
           WHERE id = $1`,
          [pr.id]
        );
        updated += 1;
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (webhookToSend) {
      await sendMerchantWebhook(
        dbPool,
        webhookToSend.merchantId,
        webhookToSend.eventType,
        webhookToSend.data
      );
    }
  }

  return { scanned: rows.length, updated };
}

export async function recoverUnlinkedRefunds(dbPool) {
  const { rows } = await dbPool.query(
    `SELECT pr.id AS request_id, p.id AS refund_payment_id
     FROM payment_requests pr
     JOIN payments p
       ON p.idempotency_key LIKE ('refund:' || pr.id || '%')
      AND p.status = 'SUCCESS'
     WHERE pr.status = 'PAID'
     ORDER BY pr.updated_at ASC
     LIMIT 50`
  );

  let updated = 0;

  for (const row of rows) {
    const client = await dbPool.connect();
    let webhookToSend = null;

    try {
      await client.query('BEGIN');

      const prRes = await client.query(
        `UPDATE payment_requests
         SET status = 'REFUNDED', refund_payment_id = $1, updated_at = NOW()
         WHERE id = $2 AND status = 'PAID'
         RETURNING id, merchant_id, order_id, amount_paise, status, payment_id, refund_payment_id`,
        [row.refund_payment_id, row.request_id]
      );
      const pr = prRes.rows[0];
      if (pr) {
        webhookToSend = {
          merchantId: pr.merchant_id,
          eventType: 'payment.refunded',
          data: {
            paymentRequestId: pr.id,
            orderId: pr.order_id,
            amountPaise: Number(pr.amount_paise),
            status: pr.status,
            paymentId: pr.payment_id,
            refundPaymentId: pr.refund_payment_id,
          },
        };
        updated += 1;
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (webhookToSend) {
      await sendMerchantWebhook(
        dbPool,
        webhookToSend.merchantId,
        webhookToSend.eventType,
        webhookToSend.data
      );
    }
  }

  return { scanned: rows.length, updated };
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
        if (!res.alreadyResolved) {
          reversed += 1;
          await releaseProcessingOnReversal(dbPool, res.payment);
        }
      } else {
        const res = await creditReceiverFromSuspense(dbPool, row.id);
        if (!res.alreadyResolved) {
          settled += 1;
          await syncPaymentRequestAndWebhook(dbPool, res.payment);
        }
      }
    } catch {
      const res = await reversePendingPayment(dbPool, row.id, 'Recovery job reversal');
      if (!res.alreadyResolved) {
        reversed += 1;
        await releaseProcessingOnReversal(dbPool, res.payment);
      }
    }
  }

  await recoverStaleProcessingRequests(dbPool, { staleAfterMs });
  await recoverUnlinkedRefunds(dbPool);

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
