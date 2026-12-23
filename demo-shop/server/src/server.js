import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';

const PORT = Number(process.env.PORT) || 5005;
const TURRANTPE_API_URL = process.env.TURRANTPE_API_URL || 'http://localhost:4000';
const SHOP_CLIENT_URL = process.env.SHOP_CLIENT_URL || 'http://localhost:5174';

// Catalog prices live strictly on the shop backend (never trusted from the browser)
const CATALOG = [
  { id: 'chai', name: 'Masala Chai', description: 'Hot spiced tea', pricePaise: 2500 },
  { id: 'coffee', name: 'Filter Coffee', description: 'South Indian brew', pricePaise: 6000 },
  { id: 'book', name: 'System Design Guide', description: 'Digital handbook', pricePaise: 19900 },
];

// In-memory order store for this demo shop
const orders = new Map();

const app = express();
app.use(cors({ origin: SHOP_CLIENT_URL }));

// Capture rawBody on /webhook so HMAC-SHA256 verification uses the exact bytes sent
app.use(
  express.json({
    verify: (req, _res, buf) => {
      if (req.originalUrl === '/webhook') {
        req.rawBody = buf.toString('utf8');
      }
    },
  })
);

app.get('/api/items', (_req, res) => {
  res.json({ items: CATALOG });
});

app.get('/api/orders', (_req, res) => {
  res.json({ orders: Array.from(orders.values()).reverse() });
});

app.post('/api/orders', async (req, res) => {
  const { itemId } = req.body || {};
  const item = CATALOG.find((i) => i.id === itemId);
  if (!item) {
    return res.status(400).json({ error: 'Invalid itemId' });
  }

  const apiKey = process.env.TURRANTPE_API_KEY;
  if (!apiKey || apiKey.includes('your_merchant_api_key')) {
    return res.status(500).json({ error: 'Set TURRANTPE_API_KEY in demo-shop/server/.env' });
  }

  const orderId = `ORD-${Date.now()}`;

  try {
    const tpRes = await fetch(`${TURRANTPE_API_URL}/api/merchant/payment-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        orderId,
        amountPaise: item.pricePaise,
        expiresInSeconds: 900,
        note: item.name,
      }),
    });

    const data = await tpRes.json();
    if (!tpRes.ok) {
      return res.status(tpRes.status).json({ error: data.error || 'TurrantPe request failed' });
    }

    const redirectUrl = encodeURIComponent(`${SHOP_CLIENT_URL}/?orderId=${orderId}`);
    const checkoutUrl = `${data.checkoutUrl}?redirectUrl=${redirectUrl}`;

    const order = {
      orderId,
      item,
      amountPaise: item.pricePaise,
      paymentRequestId: data.paymentRequest.id,
      checkoutUrl,
      status: 'PENDING',
      verifiedVia: null,
      createdAt: new Date().toISOString(),
    };
    orders.set(orderId, order);

    return res.status(201).json({ order, checkoutUrl });
  } catch (err) {
    return res.status(502).json({ error: `Could not reach TurrantPe: ${err.message}` });
  }
});

// Verify order status from TurrantPe backend — never trust a browser redirect alone
app.get('/api/orders/:orderId', async (req, res) => {
  const order = orders.get(req.params.orderId);
  if (!order) {
    return res.status(404).json({ error: 'Order not found' });
  }

  if (order.status === 'PENDING' && process.env.TURRANTPE_API_KEY) {
    try {
      const tpRes = await fetch(
        `${TURRANTPE_API_URL}/api/merchant/payment-requests/${encodeURIComponent(order.orderId)}`,
        { headers: { 'x-api-key': process.env.TURRANTPE_API_KEY } }
      );
      if (tpRes.ok) {
        const { paymentRequest } = await tpRes.json();
        if (paymentRequest?.status === 'PAID') {
          order.status = 'PAID';
          order.verifiedVia = order.verifiedVia || 'status_check';
        } else if (paymentRequest?.status === 'EXPIRED') {
          order.status = 'EXPIRED';
        } else if (paymentRequest?.status === 'REFUNDED') {
          order.status = 'REFUNDED';
        }
      }
    } catch {
      // Keep current status if TurrantPe is temporarily unreachable
    }
  }

  return res.json({ order });
});

// Signed webhook receiver (HMAC-SHA256)
app.post('/webhook', (req, res) => {
  const secret = process.env.TURRANTPE_WEBHOOK_SECRET;
  const signature = req.headers['x-turrantpe-signature'];
  const timestamp = req.headers['x-turrantpe-timestamp'];
  const rawBody = req.rawBody || JSON.stringify(req.body || {});

  if (!secret || !signature || !timestamp) {
    return res.status(400).json({ error: 'Missing webhook signature headers' });
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const sigBuf = Buffer.from(String(signature));
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  const { type, data } = req.body || {};
  const order = data?.orderId ? orders.get(data.orderId) : null;
  if (order) {
    if (type === 'payment.succeeded') {
      order.status = 'PAID';
      order.verifiedVia = 'webhook';
    } else if (type === 'payment.refunded') {
      order.status = 'REFUNDED';
      order.verifiedVia = 'webhook';
    }
  }

  console.log(`[Demo Shop] Verified webhook ${type} for order ${data?.orderId}`);
  return res.json({ received: true });
});

app.listen(PORT, () => {
  console.log(`Demo Shop server listening on http://localhost:${PORT}`);
});
