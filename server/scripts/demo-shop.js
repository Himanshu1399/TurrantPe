// Small demo shop script to test TurrantPe's Merchant Payment API & signed webhooks.
// Usage:
//   TURRANTPE_API_KEY=tp_live_... TURRANTPE_WEBHOOK_SECRET=whsec_... node scripts/demo-shop.js

import crypto from 'node:crypto';
import http from 'node:http';

const API_BASE = process.env.TURRANTPE_API_URL || 'http://localhost:4000';
const API_KEY = process.env.TURRANTPE_API_KEY;
const WEBHOOK_SECRET = process.env.TURRANTPE_WEBHOOK_SECRET;
const WEBHOOK_PORT = Number(process.env.DEMO_SHOP_PORT) || 5005;

if (!API_KEY || !WEBHOOK_SECRET) {
  console.error('Set TURRANTPE_API_KEY and TURRANTPE_WEBHOOK_SECRET environment variables first.');
  process.exit(1);
}

// 1. Start local webhook receiver
const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/webhook') {
    res.writeHead(404).end();
    return;
  }

  let rawBody = '';
  req.on('data', (chunk) => {
    rawBody += chunk;
  });
  req.on('end', () => {
    const eventId = req.headers['x-turrantpe-event-id'];
    const timestamp = req.headers['x-turrantpe-timestamp'];
    const signature = req.headers['x-turrantpe-signature'];

    const expectedSig = crypto
      .createHmac('sha256', WEBHOOK_SECRET)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');

    const valid = signature === expectedSig;
    console.log('\n[Demo Shop Webhook Received]');
    console.log('  Event ID :', eventId);
    console.log('  Signature:', valid ? 'VALID (HMAC-SHA256 verified)' : 'INVALID');
    console.log('  Payload  :', rawBody);

    res.writeHead(valid ? 200 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ received: valid }));
  });
});

server.listen(WEBHOOK_PORT, async () => {
  console.log(`Demo shop webhook listener running on http://localhost:${WEBHOOK_PORT}/webhook`);

  const orderId = `order_${Date.now()}`;
  const res = await fetch(`${API_BASE}/api/merchant/payment-requests`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
    },
    body: JSON.stringify({
      orderId,
      amountPaise: 14900, // ₹149.00
      expiresInSeconds: 900,
      note: 'Demo Shop Order',
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    console.error('Failed to create payment request:', data);
    process.exit(1);
  }

  console.log('\n[Payment Request Created]');
  console.log('  Order ID    :', orderId);
  console.log('  Amount      : ₹149.00');
  console.log('  Checkout URL:', data.checkoutUrl);
  console.log('\nOpen the Checkout URL in your browser, log in, and approve with your 4-digit UPI PIN.');
  console.log(`Check status anytime: GET ${API_BASE}/api/merchant/payment-requests/${orderId}`);
});
