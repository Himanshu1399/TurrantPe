import { verifySecret } from '../user/index.js';
import { insertLedgerPair } from '../ledger/index.js';
import { notifyUser } from '../events/realtime.js';
import { getChaosState, setChaosState } from '../dev/chaos.js';

const SUSPENSE_VPA = 'suspense@turrantpe';

class PaymentError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

export async function findPaymentById(dbPool, id) {
  const { rows } = await dbPool.query(
    `SELECT id, idempotency_key, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at
     FROM payments
     WHERE id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function listPaymentsByAccountId(dbPool, accountId, limit = 50) {
  const { rows } = await dbPool.query(
    `SELECT id, idempotency_key, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at
     FROM payments
     WHERE from_account_id = $1 OR to_account_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [accountId, limit]
  );
  return rows;
}

export async function getPaymentTrail(dbPool, paymentId) {
  const payment = await findPaymentById(dbPool, paymentId);
  if (!payment) return null;

  const { rows: events } = await dbPool.query(
    `SELECT id, payment_id, step, message, created_at
     FROM payment_events
     WHERE payment_id = $1
     ORDER BY created_at ASC, id ASC`,
    [paymentId]
  );

  return { payment, events };
}

async function recordPaymentEvent(clientOrPool, paymentId, step, message) {
  await clientOrPool.query(
    `INSERT INTO payment_events (payment_id, step, message, created_at)
     VALUES ($1, $2, $3, clock_timestamp())`,
    [paymentId, step, message]
  );
}

async function notifyAccountOwners(dbPool, accountIds, payload) {
  try {
    const { rows } = await dbPool.query(
      `SELECT DISTINCT COALESCE(a.user_id, m.owner_user_id) AS owner_id
       FROM accounts a
       LEFT JOIN merchants m ON m.id = a.merchant_id
       WHERE a.id = ANY($1::uuid[])`,
      [accountIds]
    );
    for (const row of rows) {
      if (row.owner_id) {
        notifyUser(row.owner_id, 'wallet_updated', payload);
      }
    }
  } catch {
    // Non-fatal
  }
}

async function resolveSenderAccount(dbPool, userId, fromAccountId) {
  if (fromAccountId) {
    const { rows } = await dbPool.query(
      `SELECT a.id, a.vpa
       FROM accounts a
       LEFT JOIN merchants m ON m.id = a.merchant_id
       WHERE a.id = $1 AND (a.user_id = $2 OR m.owner_user_id = $2)
       LIMIT 1`,
      [fromAccountId, userId]
    );
    if (!rows[0]) {
      throw new PaymentError(403, 'You do not own this sender account');
    }
    return rows[0];
  }

  const { rows } = await dbPool.query(
    `SELECT id, vpa
     FROM accounts
     WHERE user_id = $1 AND account_type = 'STANDARD' AND status = 'ACTIVE'
     ORDER BY created_at ASC
     LIMIT 1`,
    [userId]
  );
  if (!rows[0]) {
    throw new PaymentError(404, 'No active sender account found for user');
  }
  return rows[0];
}

// Step 1: Debit Bank (Sender -> SYSTEM suspense account) in Transaction 1
async function debitSenderToSuspense(
  dbPool,
  { idempotencyKey, userId, fromAccountId, toVpa, amountPaise, pin, note }
) {
  const senderRef = await resolveSenderAccount(dbPool, userId, fromAccountId);
  if (senderRef.vpa === toVpa) {
    throw new PaymentError(400, 'Cannot pay the same VPA');
  }

  const client = await dbPool.connect();
  let rolledBack = false;

  try {
    await client.query('BEGIN');

    // 1. User-scoped idempotency check (must match sender, receiver, and amount)
    const existingRes = await client.query(
      `SELECT id, idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at
       FROM payments
       WHERE initiated_by_user_id = $1 AND idempotency_key = $2`,
      [userId, idempotencyKey]
    );
    if (existingRes.rows[0]) {
      const existing = existingRes.rows[0];
      const toRes = await client.query(`SELECT id FROM accounts WHERE vpa = $1`, [toVpa]);
      const expectedToId = toRes.rows[0]?.id;
      if (
        existing.from_account_id !== senderRef.id ||
        existing.to_account_id !== expectedToId ||
        BigInt(existing.amount_paise) !== BigInt(amountPaise)
      ) {
        throw new PaymentError(
          409,
          'Idempotency key already used with different sender, receiver, or amount'
        );
      }
      await client.query('COMMIT');
      return { payment: existing, idempotentReplay: true };
    }

    // 2. Lock sender, suspense, and receiver accounts in deterministic ID order
    const accountsRes = await client.query(
      `SELECT id, user_id, merchant_id, vpa, account_type, balance_paise, status
       FROM accounts
       WHERE id = $1 OR vpa = $2 OR (vpa = $3 AND account_type = 'SYSTEM')
       ORDER BY id ASC
       FOR UPDATE`,
      [senderRef.id, toVpa, SUSPENSE_VPA]
    );

    const fromAccount = accountsRes.rows.find((a) => a.id === senderRef.id);
    const toAccount = accountsRes.rows.find((a) => a.vpa === toVpa);
    const suspenseAccount = accountsRes.rows.find((a) => a.vpa === SUSPENSE_VPA);

    if (!suspenseAccount) {
      throw new Error('SYSTEM suspense account not initialized');
    }
    if (!fromAccount) {
      throw new PaymentError(404, 'Sender account not found');
    }
    if (!toAccount) {
      throw new PaymentError(404, 'Receiver VPA account not found');
    }
    if (fromAccount.account_type !== 'STANDARD' || toAccount.account_type !== 'STANDARD') {
      throw new PaymentError(403, 'Cannot transfer directly with SYSTEM account');
    }
    if (fromAccount.status !== 'ACTIVE' || toAccount.status !== 'ACTIVE') {
      throw new PaymentError(409, 'Both accounts must be ACTIVE');
    }

    // 3. Verify 4-digit UPI PIN with 3-attempt / 15-minute lockout
    const userRes = await client.query(
      `SELECT id, pin_hash, pin_failed_attempts, pin_locked_until
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [userId]
    );
    const user = userRes.rows[0];
    if (!user) {
      throw new PaymentError(401, 'User not found');
    }
    if (user.pin_locked_until && new Date(user.pin_locked_until) > new Date()) {
      throw new PaymentError(423, 'UPI PIN is locked for 15 minutes due to 3 wrong attempts');
    }

    const pinValid = await verifySecret(pin, user.pin_hash);
    if (!pinValid) {
      await client.query('ROLLBACK');
      rolledBack = true;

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
        [userId]
      );
      const attempts = lockRes.rows[0]?.pin_failed_attempts || 1;
      if (attempts >= 3) {
        throw new PaymentError(423, 'UPI PIN locked for 15 minutes after 3 wrong attempts');
      }
      throw new PaymentError(401, `Invalid UPI PIN (${attempts}/3 attempts)`);
    }

    if (user.pin_failed_attempts > 0 || user.pin_locked_until) {
      await client.query(
        `UPDATE users SET pin_failed_attempts = 0, pin_locked_until = NULL WHERE id = $1`,
        [userId]
      );
    }

    // 4. Check sufficient balance
    if (BigInt(fromAccount.balance_paise) < BigInt(amountPaise)) {
      throw new PaymentError(409, 'Insufficient balance');
    }

    // 5. Move money from Sender -> Suspense (Transaction 1)
    const debitRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise - $1 WHERE id = $2 RETURNING balance_paise`,
      [amountPaise, fromAccount.id]
    );
    const suspenseCreditRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise + $1 WHERE id = $2 RETURNING balance_paise`,
      [amountPaise, suspenseAccount.id]
    );

    const paymentRes = await client.query(
      `INSERT INTO payments (idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, note, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
       RETURNING id, idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at`,
      [idempotencyKey, userId, fromAccount.id, toAccount.id, amountPaise, note || null]
    );
    const payment = paymentRes.rows[0];

    await insertLedgerPair(client, {
      paymentId: payment.id,
      fromAccountId: fromAccount.id,
      toAccountId: suspenseAccount.id,
      amountPaise,
      fromBalanceAfter: debitRes.rows[0].balance_paise,
      toBalanceAfter: suspenseCreditRes.rows[0].balance_paise,
    });

    await recordPaymentEvent(
      client,
      payment.id,
      'PAYMENT_INITIATED',
      `Initiated transfer from ${fromAccount.vpa} to ${toAccount.vpa}`
    );
    await recordPaymentEvent(
      client,
      payment.id,
      'SENDER_DEBITED',
      `Debit Bank: debited ${fromAccount.vpa} and held funds in ${SUSPENSE_VPA}`
    );

    await client.query('COMMIT');
    await notifyAccountOwners(dbPool, [fromAccount.id], { paymentId: payment.id });
    return { payment, fromVpa: fromAccount.vpa, toVpa: toAccount.vpa, idempotentReplay: false };
  } catch (error) {
    if (!rolledBack) {
      await client.query('ROLLBACK');
    }

    if (error.code === '23505' && error.constraint === 'uq_payments_user_idempotency') {
      const replayRes = await dbPool.query(
        `SELECT id, idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at
         FROM payments
         WHERE initiated_by_user_id = $1 AND idempotency_key = $2`,
        [userId, idempotencyKey]
      );
      if (replayRes.rows[0]) {
        const existing = replayRes.rows[0];
        const toRes = await dbPool.query(`SELECT id FROM accounts WHERE vpa = $1`, [toVpa]);
        if (
          existing.from_account_id !== senderRef.id ||
          existing.to_account_id !== toRes.rows[0]?.id ||
          BigInt(existing.amount_paise) !== BigInt(amountPaise)
        ) {
          throw new PaymentError(
            409,
            'Idempotency key already used with different sender, receiver, or amount'
          );
        }
        return { payment: existing, idempotentReplay: true };
      }
    }

    throw error;
  } finally {
    client.release();
  }
}

// Step 2: Credit Bank (SYSTEM suspense account -> Receiver) in Transaction 2
export async function creditReceiverFromSuspense(dbPool, paymentId) {
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    const payRes = await client.query(
      `SELECT id, idempotency_key, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at
       FROM payments
       WHERE id = $1
       FOR UPDATE`,
      [paymentId]
    );
    const payment = payRes.rows[0];
    if (!payment || payment.status !== 'PENDING') {
      await client.query('COMMIT');
      return { payment, alreadyResolved: true };
    }

    const suspenseRes = await client.query(
      `SELECT id FROM accounts WHERE vpa = $1 AND account_type = 'SYSTEM'`,
      [SUSPENSE_VPA]
    );
    const suspenseId = suspenseRes.rows[0]?.id;
    if (!suspenseId) {
      throw new Error('SYSTEM suspense account not initialized');
    }

    const accountsRes = await client.query(
      `SELECT id, vpa, status
       FROM accounts
       WHERE id IN ($1, $2)
       ORDER BY id ASC
       FOR UPDATE`,
      [suspenseId, payment.to_account_id]
    );
    const toAccount = accountsRes.rows.find((a) => a.id === payment.to_account_id);
    if (!toAccount || toAccount.status !== 'ACTIVE') {
      throw new PaymentError(409, 'Receiver account is not active');
    }

    const suspenseDebitRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise - $1 WHERE id = $2 RETURNING balance_paise`,
      [payment.amount_paise, suspenseId]
    );
    const receiverCreditRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise + $1 WHERE id = $2 RETURNING balance_paise`,
      [payment.amount_paise, toAccount.id]
    );

    const updatedPayRes = await client.query(
      `UPDATE payments
       SET status = 'SUCCESS', updated_at = NOW()
       WHERE id = $1
       RETURNING id, idempotency_key, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at`,
      [payment.id]
    );

    await insertLedgerPair(client, {
      paymentId: payment.id,
      fromAccountId: suspenseId,
      toAccountId: toAccount.id,
      amountPaise: payment.amount_paise,
      fromBalanceAfter: suspenseDebitRes.rows[0].balance_paise,
      toBalanceAfter: receiverCreditRes.rows[0].balance_paise,
    });

    await recordPaymentEvent(
      client,
      payment.id,
      'RECEIVER_CREDITED',
      `Credit Bank: settled funds from ${SUSPENSE_VPA} to ${toAccount.vpa}`
    );
    await recordPaymentEvent(client, payment.id, 'PAYMENT_SUCCESS', 'Payment completed');

    await client.query('COMMIT');
    await notifyAccountOwners(dbPool, [payment.from_account_id, payment.to_account_id], {
      paymentId: payment.id,
    });

    return { payment: updatedPayRes.rows[0], alreadyResolved: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// Reversal: Move money from SYSTEM suspense -> Sender exactly once
export async function reversePendingPayment(dbPool, paymentId, reason = 'Credit bank failed') {
  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    const payRes = await client.query(
      `SELECT id, idempotency_key, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at
       FROM payments
       WHERE id = $1
       FOR UPDATE`,
      [paymentId]
    );
    const payment = payRes.rows[0];
    if (!payment || payment.status !== 'PENDING') {
      await client.query('COMMIT');
      return { payment, alreadyResolved: true };
    }

    const suspenseRes = await client.query(
      `SELECT id FROM accounts WHERE vpa = $1 AND account_type = 'SYSTEM'`,
      [SUSPENSE_VPA]
    );
    const suspenseId = suspenseRes.rows[0]?.id;

    const accountsRes = await client.query(
      `SELECT id, vpa
       FROM accounts
       WHERE id IN ($1, $2)
       ORDER BY id ASC
       FOR UPDATE`,
      [suspenseId, payment.from_account_id]
    );
    const fromAccount = accountsRes.rows.find((a) => a.id === payment.from_account_id);

    const suspenseDebitRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise - $1 WHERE id = $2 RETURNING balance_paise`,
      [payment.amount_paise, suspenseId]
    );
    const senderCreditRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise + $1 WHERE id = $2 RETURNING balance_paise`,
      [payment.amount_paise, fromAccount.id]
    );

    const updatedPayRes = await client.query(
      `UPDATE payments
       SET status = 'REVERSED', updated_at = NOW()
       WHERE id = $1
       RETURNING id, idempotency_key, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at`,
      [payment.id]
    );

    await insertLedgerPair(client, {
      paymentId: payment.id,
      fromAccountId: suspenseId,
      toAccountId: fromAccount.id,
      amountPaise: payment.amount_paise,
      fromBalanceAfter: suspenseDebitRes.rows[0].balance_paise,
      toBalanceAfter: senderCreditRes.rows[0].balance_paise,
    });

    await recordPaymentEvent(
      client,
      payment.id,
      'REVERSAL_INITIATED',
      `${reason}. Reversing funds from ${SUSPENSE_VPA} to ${fromAccount.vpa}`
    );
    await recordPaymentEvent(
      client,
      payment.id,
      'PAYMENT_REVERSED',
      `Funds safely returned to ${fromAccount.vpa}`
    );

    await client.query('COMMIT');
    await notifyAccountOwners(dbPool, [payment.from_account_id], { paymentId: payment.id });

    return { payment: updatedPayRes.rows[0], alreadyResolved: false };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function executePayment(
  dbPool,
  {
    idempotencyKey,
    userId,
    fromAccountId,
    toVpa,
    amountPaise,
    pin,
    note,
    enableChaos = process.env.ENABLE_CHAOS === 'true',
    onStopAfterDebit,
  }
) {
  const step1 = await debitSenderToSuspense(dbPool, {
    idempotencyKey,
    userId,
    fromAccountId,
    toVpa,
    amountPaise,
    pin,
    note,
  });

  if (step1.idempotentReplay) {
    return step1;
  }

  const { payment } = step1;
  const chaos = enableChaos ? getChaosState() : {};

  // Chaos: simulate server crash/stop right after Step 1 commits
  if (chaos.stopAfterDebit) {
    setChaosState({ stopAfterDebit: false });
    await recordPaymentEvent(
      dbPool,
      payment.id,
      'SERVER_STOPPED_AFTER_DEBIT',
      'Chaos Mode: server stopped after Debit Bank; payment left PENDING for recovery'
    );
    if (typeof onStopAfterDebit === 'function') {
      await onStopAfterDebit(payment);
      return { payment, pendingRecovery: true, idempotentReplay: false };
    }
    setTimeout(() => process.exit(1), 50);
    throw new PaymentError(
      503,
      'Chaos Mode: server stopped after debit. Payment is PENDING and will recover on restart.',
      { payment }
    );
  }

  // Chaos: simulate slow Credit Bank response
  if (chaos.slowResponseMs > 0) {
    console.log(
      `[TurrantPe] Step 1 COMMITTED: payment ${payment.id} is PENDING; waiting ${chaos.slowResponseMs}ms before Step 2`
    );
    await recordPaymentEvent(
      dbPool,
      payment.id,
      'CREDIT_BANK_SLOW',
      `Chaos Mode: Credit Bank delayed by ${chaos.slowResponseMs}ms`
    );
    await new Promise((resolve) => setTimeout(resolve, chaos.slowResponseMs));
  }

  // Chaos: simulate Credit Bank failure -> reverse money to sender
  if (chaos.creditBankFails) {
    await recordPaymentEvent(
      dbPool,
      payment.id,
      'CREDIT_BANK_FAILED',
      'Chaos Mode: Credit Bank rejected the transfer'
    );
    const { payment: reversedPayment } = await reversePendingPayment(
      dbPool,
      payment.id,
      'Credit Bank failed'
    );
    throw new PaymentError(
      502,
      'Credit Bank failed — amount has been reversed to your account.',
      { payment: reversedPayment }
    );
  }

  try {
    const step2 = await creditReceiverFromSuspense(dbPool, payment.id);
    return { payment: step2.payment, idempotentReplay: false };
  } catch (error) {
    await recordPaymentEvent(
      dbPool,
      payment.id,
      'CREDIT_BANK_FAILED',
      error.message || 'Credit Bank failed'
    );
    const { payment: reversedPayment } = await reversePendingPayment(
      dbPool,
      payment.id,
      error.message || 'Credit Bank failed'
    );
    throw new PaymentError(
      502,
      'Credit Bank failed — amount has been reversed to your account.',
      { payment: reversedPayment }
    );
  }
}

// Reuses the 2-step suspense transfer flow for merchant-initiated refunds (no customer PIN required)
export async function executeMerchantRefundTransfer(
  dbPool,
  { idempotencyKey, initiatedByUserId, merchantAccountId, customerAccountId, amountPaise, note }
) {
  const client = await dbPool.connect();
  let paymentId;

  try {
    await client.query('BEGIN');

    const existingRes = await client.query(
      `SELECT id, idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, note, status, created_at, updated_at
       FROM payments
       WHERE initiated_by_user_id = $1 AND idempotency_key = $2`,
      [initiatedByUserId, idempotencyKey]
    );
    if (existingRes.rows[0]) {
      await client.query('COMMIT');
      return { payment: existingRes.rows[0], idempotentReplay: true };
    }

    const suspenseRes = await client.query(
      `SELECT id FROM accounts WHERE vpa = $1 AND account_type = 'SYSTEM'`,
      [SUSPENSE_VPA]
    );
    const suspenseId = suspenseRes.rows[0]?.id;

    const accountsRes = await client.query(
      `SELECT id, vpa, balance_paise, status
       FROM accounts
       WHERE id IN ($1, $2, $3)
       ORDER BY id ASC
       FOR UPDATE`,
      [merchantAccountId, suspenseId, customerAccountId]
    );
    const fromAcc = accountsRes.rows.find((a) => a.id === merchantAccountId);
    const toAcc = accountsRes.rows.find((a) => a.id === customerAccountId);

    if (!fromAcc || !toAcc) {
      throw new PaymentError(404, 'Merchant or customer account not found');
    }
    if (BigInt(fromAcc.balance_paise) < BigInt(amountPaise)) {
      throw new PaymentError(409, 'Merchant has insufficient balance to refund');
    }

    const debitRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise - $1 WHERE id = $2 RETURNING balance_paise`,
      [amountPaise, fromAcc.id]
    );
    const suspRes = await client.query(
      `UPDATE accounts SET balance_paise = balance_paise + $1 WHERE id = $2 RETURNING balance_paise`,
      [amountPaise, suspenseId]
    );

    const payRes = await client.query(
      `INSERT INTO payments (idempotency_key, initiated_by_user_id, from_account_id, to_account_id, amount_paise, note, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
       RETURNING id`,
      [idempotencyKey, initiatedByUserId, fromAcc.id, toAcc.id, amountPaise, note || 'Merchant refund']
    );
    paymentId = payRes.rows[0].id;

    await insertLedgerPair(client, {
      paymentId,
      fromAccountId: fromAcc.id,
      toAccountId: suspenseId,
      amountPaise,
      fromBalanceAfter: debitRes.rows[0].balance_paise,
      toBalanceAfter: suspRes.rows[0].balance_paise,
    });

    await recordPaymentEvent(
      client,
      paymentId,
      'REFUND_INITIATED',
      `Merchant refund debited from ${fromAcc.vpa} into ${SUSPENSE_VPA}`
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const step2 = await creditReceiverFromSuspense(dbPool, paymentId);
  return { payment: step2.payment, idempotentReplay: false };
}

export { PaymentError };
