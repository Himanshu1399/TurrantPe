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
      lastError = err.message || 'Network error';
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

  await dbPool.query(
    `UPDATE webhook_deliveries
     SET status = 'FAILED', updated_at = NOW()
     WHERE id = $1`,
    [deliveryId]
  );

  return { delivered: false, attempts: maxAttempts, eventId, lastError };
}
