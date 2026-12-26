import crypto from 'node:crypto';
import {
  executeMerchantRefundTransfer,
  executePayment,
  PaymentError,
} from '../payment/payment.repository.js';
import { deliverWebhook } from './webhooks.js';

class MerchantError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

export function hashApiKey(apiKey) {
  return crypto.createHash('sha256').update(apiKey).digest('hex');
}

export async function createMerchantWithAccount(
  dbPool,
  { ownerUserId, businessName, mcc, vpa }
) {
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    const userRes = await client.query(`SELECT id FROM users WHERE id = $1`, [ownerUserId]);
    if (!userRes.rows[0]) {
      throw new MerchantError(404, 'Owner user not found');
    }

    const merchantRes = await client.query(
      `INSERT INTO merchants (owner_user_id, business_name, mcc)
       VALUES ($1, $2, $3)
       RETURNING id, owner_user_id, business_name, mcc, status, created_at`,
      [ownerUserId, businessName, mcc || null]
    );
    const merchant = merchantRes.rows[0];

    const accountRes = await client.query(
      `INSERT INTO accounts (merchant_id, vpa, balance_paise)
       VALUES ($1, $2, 0)
       RETURNING id, user_id, merchant_id, vpa, balance_paise, status, created_at`,
      [merchant.id, vpa]
    );

    await client.query('COMMIT');
    return { merchant, account: accountRes.rows[0] };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function findMerchantById(dbPool, id) {
  const { rows } = await dbPool.query(
    `SELECT m.id, m.owner_user_id, m.business_name, m.mcc, m.status,
            m.api_key_prefix, m.webhook_url, m.created_at,
            a.id AS account_id, a.vpa, a.balance_paise
     FROM merchants m
     LEFT JOIN accounts a ON a.merchant_id = m.id
     WHERE m.id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function listMerchants(dbPool, { ownerUserId } = {}) {
  const { rows } = await dbPool.query(
    `SELECT m.id, m.owner_user_id, m.business_name, m.mcc, m.status,
            m.api_key_prefix, m.webhook_url, m.created_at,
            a.id AS account_id, a.vpa, a.balance_paise
     FROM merchants m
     LEFT JOIN accounts a ON a.merchant_id = m.id
     WHERE m.owner_user_id = $1
     ORDER BY m.created_at DESC`,
    [ownerUserId]
  );
  return rows;
}

export async function generateMerchantCredentials(
  dbPool,
  { merchantId, ownerUserId, webhookUrl, redirectUrl }
) {
  const apiKey = `tp_live_${crypto.randomBytes(24).toString('hex')}`;
  const apiKeyPrefix = apiKey.slice(0, 14);
  const apiKeyHash = hashApiKey(apiKey);
  const webhookSecret = `whsec_${crypto.randomBytes(24).toString('hex')}`;

  const { rows } = await dbPool.query(
    `UPDATE merchants
     SET api_key_prefix = $1,
         api_key_hash = $2,
         webhook_url = COALESCE($3, webhook_url),
         redirect_url = COALESCE($4, redirect_url),
         webhook_secret = $5
     WHERE id = $6 AND owner_user_id = $7
     RETURNING id, business_name, api_key_prefix, webhook_url, redirect_url`,
    [
      apiKeyPrefix,
      apiKeyHash,
      webhookUrl || null,
      redirectUrl || null,
      webhookSecret,
      merchantId,
      ownerUserId,
    ]
  );

  if (!rows[0]) {
    throw new MerchantError(404, 'Merchant not found or not owned by you');
  }

  return {
    merchantId: rows[0].id,
    businessName: rows[0].business_name,
    apiKey, // Shown once!
    apiKeyPrefix: rows[0].api_key_prefix,
    webhookUrl: rows[0].webhook_url,
    redirectUrl: rows[0].redirect_url,
    webhookSecret,
  };
}

export async function findMerchantByApiKey(dbPool, apiKey) {
  if (!apiKey || typeof apiKey !== 'string') return null;
  const apiKeyHash = hashApiKey(apiKey.trim());
  const { rows } = await dbPool.query(
    `SELECT m.id, m.owner_user_id, m.business_name, m.status, m.webhook_url, m.redirect_url, m.webhook_secret,
            a.id AS account_id, a.vpa
     FROM merchants m
     JOIN accounts a ON a.merchant_id = m.id
     WHERE m.api_key_hash = $1 AND m.status = 'ACTIVE'
     LIMIT 1`,
    [apiKeyHash]
  );
  return rows[0] || null;
}

export async function createPaymentRequest(
  dbPool,
  { merchantId, orderId, amountPaise, expiresInSeconds = 900, note, redirectUrl }
) {
  try {
    const { rows } = await dbPool.query(
      `INSERT INTO payment_requests (merchant_id, order_id, amount_paise, note, redirect_url, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + ($6::int * INTERVAL '1 second'))
       RETURNING id, merchant_id, order_id, amount_paise, note, redirect_url, status, payment_id, refund_payment_id, expires_at, created_at`,
      [merchantId, orderId, amountPaise, note || null, redirectUrl || null, expiresInSeconds]
    );
    return rows[0];
  } catch (error) {
    if (error.code === '23505' && error.constraint === 'uq_merchant_order_id') {
      throw new MerchantError(409, 'A payment request already exists for this orderId');
    }
    throw error;
  }
}

export async function findPaymentRequestByOrderId(dbPool, { merchantId, orderId }) {
  const { rows } = await dbPool.query(
    `SELECT id, merchant_id, order_id, amount_paise, note, status, payment_id, refund_payment_id, expires_at, created_at, updated_at
     FROM payment_requests
     WHERE merchant_id = $1 AND order_id = $2`,
    [merchantId, orderId]
  );
  const pr = rows[0];
  if (!pr) return null;

  if (pr.status === 'PENDING' && new Date(pr.expires_at) <= new Date()) {
    const expRes = await dbPool.query(
      `UPDATE payment_requests SET status = 'EXPIRED', updated_at = NOW() WHERE id = $1 AND status = 'PENDING' RETURNING *`,
      [pr.id]
    );
    return expRes.rows[0] || pr;
  }

  return pr;
}

export async function findPaymentRequestForCheckout(dbPool, requestId) {
  const { rows } = await dbPool.query(
    `SELECT pr.id, pr.merchant_id, pr.order_id, pr.amount_paise, pr.note, pr.redirect_url, pr.status,
            pr.payment_id, pr.expires_at, pr.created_at,
            m.business_name, m.webhook_url, m.webhook_secret,
            a.vpa AS merchant_vpa
     FROM payment_requests pr
     JOIN merchants m ON m.id = pr.merchant_id
     JOIN accounts a ON a.merchant_id = m.id
     WHERE pr.id = $1`,
    [requestId]
  );
  const pr = rows[0];
  if (!pr) return null;

  if (pr.status === 'PENDING' && new Date(pr.expires_at) <= new Date()) {
    await dbPool.query(
      `UPDATE payment_requests SET status = 'EXPIRED', updated_at = NOW() WHERE id = $1 AND status = 'PENDING'`,
      [pr.id]
    );
    pr.status = 'EXPIRED';
  }

  return pr;
}

export async function approveCheckoutRequest(
  dbPool,
  { requestId, userId, fromAccountId, pin, enableChaos = process.env.ENABLE_CHAOS === 'true', onStopAfterDebit }
) {
  // Atomically claim the PENDING request as PROCESSING so two buyers cannot approve concurrently
  const claimRes = await dbPool.query(
    `UPDATE payment_requests
     SET status = 'PROCESSING', updated_at = NOW()
     WHERE id = $1 AND status = 'PENDING' AND expires_at > NOW()
     RETURNING id`,
    [requestId]
  );

  if (!claimRes.rows[0]) {
    const current = await findPaymentRequestForCheckout(dbPool, requestId);
    if (!current) {
      throw new MerchantError(404, 'Payment request not found');
    }
    if (current.status === 'EXPIRED') {
      throw new MerchantError(410, 'Payment request has expired');
    }
    throw new MerchantError(409, `Payment request is already ${current.status}`);
  }

  const reqRow = await findPaymentRequestForCheckout(dbPool, requestId);

  // Check prior attempts for this checkout request
  const priorRes = await dbPool.query(
    `SELECT id, status
     FROM payments
     WHERE idempotency_key LIKE $1
     ORDER BY created_at DESC`,
    [`checkout:${reqRow.id}%`]
  );
  const inProgress = priorRes.rows.find((p) => p.status === 'PENDING');
  if (inProgress) {
    throw new MerchantError(409, 'A payment attempt for this order is currently pending');
  }
  const reversedCount = priorRes.rows.filter((p) => p.status === 'REVERSED').length;
  const idempotencyKey =
    reversedCount === 0
      ? `checkout:${reqRow.id}`
      : `checkout:${reqRow.id}:retry-${reversedCount}`;

  let transfer;
  try {
    transfer = await executePayment(dbPool, {
      idempotencyKey,
      userId,
      fromAccountId,
      toVpa: reqRow.merchant_vpa,
      amountPaise: Number(reqRow.amount_paise),
      pin,
      note: reqRow.note || `Order ${reqRow.order_id}`,
      enableChaos,
      onStopAfterDebit,
    });
  } catch (error) {
    // Release claim back to PENDING on failure/reversal so the user can retry
    await dbPool.query(
      `UPDATE payment_requests SET status = 'PENDING', updated_at = NOW() WHERE id = $1 AND status = 'PROCESSING'`,
      [reqRow.id]
    );
    throw error;
  }

  if (transfer.payment?.status !== 'SUCCESS') {
    return { paymentRequest: reqRow, payment: transfer.payment };
  }

  const updatedRes = await dbPool.query(
    `UPDATE payment_requests
     SET status = 'PAID', payment_id = $1, updated_at = NOW()
     WHERE id = $2 AND status = 'PROCESSING'
     RETURNING id, merchant_id, order_id, amount_paise, note, status, payment_id, expires_at, updated_at`,
    [transfer.payment.id, reqRow.id]
  );

  const paymentRequest = updatedRes.rows[0] || { ...reqRow, status: 'PAID', payment_id: transfer.payment.id };

  deliverWebhook(dbPool, {
    merchant: {
      id: reqRow.merchant_id,
      webhook_url: reqRow.webhook_url,
      webhook_secret: reqRow.webhook_secret,
    },
    eventType: 'payment.succeeded',
    data: {
      paymentRequestId: paymentRequest.id,
      orderId: paymentRequest.order_id,
      amountPaise: Number(paymentRequest.amount_paise),
      status: paymentRequest.status,
      paymentId: transfer.payment.id,
    },
  }).catch((err) => {
    console.error('Webhook delivery error:', err.message);
  });

  return { paymentRequest, payment: transfer.payment };
}

export async function refundPaymentRequest(dbPool, { merchant, orderId }) {
  const client = await dbPool.connect();
  let pr;
  let originalPayment;

  try {
    await client.query('BEGIN');

    const prRes = await client.query(
      `SELECT id, merchant_id, order_id, amount_paise, status, payment_id, refund_payment_id
       FROM payment_requests
       WHERE merchant_id = $1 AND order_id = $2
       FOR UPDATE`,
      [merchant.id, orderId]
    );
    pr = prRes.rows[0];
    if (!pr) {
      throw new MerchantError(404, 'Payment request not found');
    }
    if (pr.status === 'REFUNDED') {
      throw new MerchantError(409, 'Payment request has already been refunded');
    }
    if (pr.status !== 'PAID' || !pr.payment_id) {
      throw new MerchantError(409, `Cannot refund a payment request with status ${pr.status}`);
    }

    const payRes = await client.query(
      `SELECT id, from_account_id FROM payments WHERE id = $1`,
      [pr.payment_id]
    );
    originalPayment = payRes.rows[0];
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const priorRefunds = await dbPool.query(
    `SELECT id, status FROM payments WHERE idempotency_key LIKE $1`,
    [`refund:${pr.id}%`]
  );
  if (priorRefunds.rows.some((p) => p.status === 'PENDING')) {
    throw new MerchantError(409, 'A refund for this order is currently pending');
  }
  const reversedRefundCount = priorRefunds.rows.filter((p) => p.status === 'REVERSED').length;
  const refundKey =
    reversedRefundCount === 0
      ? `refund:${pr.id}`
      : `refund:${pr.id}:retry-${reversedRefundCount}`;

  let refundTransfer;
  try {
    refundTransfer = await executeMerchantRefundTransfer(dbPool, {
      idempotencyKey: refundKey,
      initiatedByUserId: merchant.owner_user_id,
      merchantAccountId: merchant.account_id,
      customerAccountId: originalPayment.from_account_id,
      amountPaise: Number(pr.amount_paise),
      note: `Refund for order ${orderId}`,
    });
  } catch (error) {
    if (error instanceof PaymentError) {
      throw new MerchantError(error.status, error.message);
    }
    throw error;
  }

  if (refundTransfer.payment?.status !== 'SUCCESS') {
    throw new MerchantError(502, 'Refund did not complete');
  }

  const updatedRes = await dbPool.query(
    `UPDATE payment_requests
     SET status = 'REFUNDED', refund_payment_id = $1, updated_at = NOW()
     WHERE id = $2 AND status = 'PAID'
     RETURNING id, merchant_id, order_id, amount_paise, status, payment_id, refund_payment_id, updated_at`,
    [refundTransfer.payment.id, pr.id]
  );

  const refundedRequest = updatedRes.rows[0];
  const webhookResult = await deliverWebhook(dbPool, {
    merchant,
    eventType: 'payment.refunded',
    data: {
      paymentRequestId: refundedRequest.id,
      orderId: refundedRequest.order_id,
      amountPaise: Number(refundedRequest.amount_paise),
      status: refundedRequest.status,
      paymentId: refundedRequest.payment_id,
      refundPaymentId: refundedRequest.refund_payment_id,
    },
  });

  return { paymentRequest: refundedRequest, refundPayment: refundTransfer.payment, webhookResult };
}

export { MerchantError };
