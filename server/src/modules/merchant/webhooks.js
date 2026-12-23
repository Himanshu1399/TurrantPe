import crypto from 'node:crypto';

export function signWebhookPayload(secret, timestamp, rawBody) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
}

export async function deliverWebhook(
  dbPool,
  {
    merchant,
    eventType,
    data,
    maxAttempts = 3,
    maxTotalAttempts = 5,
    timeoutMs = 5000,
    retryDelaysMs = [200, 600],
  }
) {
  if (!merchant?.webhook_url || !merchant?.webhook_secret) {
    return { skipped: true };
  }

  const eventId = `evt_${crypto.randomUUID()}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const payload = {
    id: eventId,
    type: eventType,
    createdAt: timestamp,
    data,
  };
  const rawBody = JSON.stringify(payload);

  const insertRes = await dbPool.query(
    `INSERT INTO webhook_deliveries (merchant_id, event_id, event_type, payload, attempts, status)
     VALUES ($1, $2, $3, $4::jsonb, 0, 'PENDING')
     RETURNING id`,
    [merchant.id, eventId, eventType, rawBody]
  );
  const deliveryId = insertRes.rows[0].id;

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const signature = signWebhookPayload(merchant.webhook_secret, timestamp, rawBody);
    try {
      const res = await fetch(merchant.webhook_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-TurrantPe-Event-Id': eventId,
          'X-TurrantPe-Timestamp': String(timestamp),
          'X-TurrantPe-Signature': signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        await dbPool.query(
          `UPDATE webhook_deliveries
           SET attempts = $1, status = 'DELIVERED', last_error = NULL, updated_at = NOW()
           WHERE id = $2`,
          [attempt, deliveryId]
        );
        return { delivered: true, attempts: attempt, eventId };
      }

      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err.name === 'TimeoutError' ? 'Webhook timed out' : err.message || 'Network error';
    }

    await dbPool.query(
      `UPDATE webhook_deliveries
       SET attempts = $1, last_error = $2, updated_at = NOW()
       WHERE id = $3`,
      [attempt, lastError, deliveryId]
    );

    if (attempt < maxAttempts) {
      const delay = retryDelaysMs[attempt - 1] ?? 500;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  const finalStatus = maxAttempts >= maxTotalAttempts ? 'FAILED' : 'PENDING';
  await dbPool.query(
    `UPDATE webhook_deliveries
     SET status = $1, updated_at = NOW()
     WHERE id = $2`,
    [finalStatus, deliveryId]
  );

  return { delivered: false, attempts: maxAttempts, eventId, lastError, status: finalStatus };
}

export async function retryPendingWebhooks(
  dbPool,
  { timeoutMs = 5000, maxTotalAttempts = 5 } = {}
) {
  const { rows } = await dbPool.query(
    `SELECT d.id, d.event_id, d.payload, d.attempts,
            m.webhook_url, m.webhook_secret
     FROM webhook_deliveries d
     JOIN merchants m ON m.id = d.merchant_id
     WHERE d.status = 'PENDING'
       AND m.webhook_url IS NOT NULL
       AND m.webhook_secret IS NOT NULL
     ORDER BY d.created_at ASC
     LIMIT 50`
  );

  let delivered = 0;
  let failed = 0;

  for (const row of rows) {
    const rawBody = JSON.stringify(row.payload);
    const timestamp = row.payload?.createdAt || Math.floor(Date.now() / 1000);
    const signature = signWebhookPayload(row.webhook_secret, timestamp, rawBody);
    const nextAttempts = row.attempts + 1;

    try {
      const res = await fetch(row.webhook_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-TurrantPe-Event-Id': row.event_id,
          'X-TurrantPe-Timestamp': String(timestamp),
          'X-TurrantPe-Signature': signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        await dbPool.query(
          `UPDATE webhook_deliveries
           SET attempts = $1, status = 'DELIVERED', last_error = NULL, updated_at = NOW()
           WHERE id = $2`,
          [nextAttempts, row.id]
        );
        delivered += 1;
        continue;
      }

      const nextStatus = nextAttempts >= maxTotalAttempts ? 'FAILED' : 'PENDING';
      await dbPool.query(
        `UPDATE webhook_deliveries
         SET attempts = $1, status = $2, last_error = $3, updated_at = NOW()
         WHERE id = $4`,
        [nextAttempts, nextStatus, `HTTP ${res.status}`, row.id]
      );
      if (nextStatus === 'FAILED') failed += 1;
    } catch (err) {
      const errMsg = err.name === 'TimeoutError' ? 'Webhook timed out' : err.message || 'Network error';
      const nextStatus = nextAttempts >= maxTotalAttempts ? 'FAILED' : 'PENDING';
      await dbPool.query(
        `UPDATE webhook_deliveries
         SET attempts = $1, status = $2, last_error = $3, updated_at = NOW()
         WHERE id = $4`,
        [nextAttempts, nextStatus, errMsg, row.id]
      );
      if (nextStatus === 'FAILED') failed += 1;
    }
  }

  return { scanned: rows.length, delivered, failed };
}
