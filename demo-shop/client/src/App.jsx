import { useEffect, useState } from 'react';

const MY_ORDERS_KEY = 'demoshop_order_ids';

function getMyOrderIds() {
  try {
    return JSON.parse(localStorage.getItem(MY_ORDERS_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveMyOrderId(orderId) {
  const existing = getMyOrderIds();
  if (!existing.includes(orderId)) {
    localStorage.setItem(MY_ORDERS_KEY, JSON.stringify([orderId, ...existing]));
  }
}

function formatRupees(paise) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
  }).format(Number(paise || 0) / 100);
}

export default function App() {
  const [items, setItems] = useState([]);
  const [orders, setOrders] = useState([]);
  const [activeOrder, setActiveOrder] = useState(null);
  const [error, setError] = useState('');
  const [payingId, setPayingId] = useState('');

  async function loadCatalogAndOrders() {
    try {
      const [itemsRes, ordersRes] = await Promise.all([
        fetch('/api/items'),
        fetch('/api/orders'),
      ]);
      if (itemsRes.ok) {
        const d = await itemsRes.json();
        setItems(d.items || []);
      }
      if (ordersRes.ok) {
        const d = await ordersRes.json();
        const myIds = new Set(getMyOrderIds());
        setOrders((d.orders || []).filter((o) => myIds.has(o.orderId)));
      }
    } catch {
      setError('Could not connect to Demo Shop backend (port 5005).');
    }
  }

  async function verifyOrderFromBackend(orderId) {
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}`);
      if (!res.ok) return;
      const { order } = await res.json();
      setActiveOrder(order);
      await loadCatalogAndOrders();
    } catch {
      // Ignore transient network errors
    }
  }

  useEffect(() => {
    loadCatalogAndOrders();

    const params = new URLSearchParams(window.location.search);
    const returnedOrderId = params.get('orderId');
    if (returnedOrderId) {
      verifyOrderFromBackend(returnedOrderId);
    }
  }, []);

  async function handleBuy(itemId) {
    setError('');
    setPayingId(itemId);
    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not create order');
      }
      saveMyOrderId(data.order.orderId);
      window.location.href = data.checkoutUrl;
    } catch (err) {
      setError(err.message);
      setPayingId('');
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/70">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-6 py-4">
          <div>
            <h1 className="text-lg font-bold text-white">Demo Shop</h1>
            <p className="text-xs text-slate-400">
              Merchant integration demo · Prices & API keys stay on the shop backend
            </p>
          </div>
          <span className="rounded-full border border-indigo-500/30 bg-indigo-500/15 px-3 py-1 text-xs font-medium text-indigo-300">
            Powered by TurrantPe
          </span>
        </div>
      </header>

      <main className="mx-auto max-w-4xl space-y-6 px-6 py-8">
        {error ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {error}
          </div>
        ) : null}

        {activeOrder ? (
          <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="text-xs uppercase tracking-wider text-slate-400">Order Status</p>
                <h2 className="mt-1 text-base font-bold text-white">
                  {activeOrder.orderId} · {activeOrder.item?.name} (
                  {formatRupees(activeOrder.amountPaise)})
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  {activeOrder.status === 'PAID'
                    ? `Verified via ${activeOrder.verifiedVia || 'backend'}`
                    : 'Not marked PAID until verified by webhook or backend status check.'}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span
                  className={`rounded-full px-3 py-1 text-xs font-semibold ${
                    activeOrder.status === 'PAID'
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : activeOrder.status === 'REFUNDED'
                        ? 'bg-sky-500/20 text-sky-300'
                        : 'bg-amber-500/20 text-amber-300'
                  }`}
                >
                  {activeOrder.status}
                </span>
                {activeOrder.status === 'PENDING' && activeOrder.checkoutUrl ? (
                  <a
                    href={activeOrder.checkoutUrl}
                    className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                  >
                    Complete Payment →
                  </a>
                ) : null}
                <button
                  type="button"
                  onClick={() => verifyOrderFromBackend(activeOrder.orderId)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-white hover:bg-slate-700 cursor-pointer"
                >
                  Re-check Status
                </button>
              </div>
            </div>
          </section>
        ) : null}

        <section className="grid gap-4 sm:grid-cols-3">
          {items.map((item) => (
            <div
              key={item.id}
              className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/60 p-5"
            >
              <div>
                <h3 className="text-base font-semibold text-white">{item.name}</h3>
                <p className="mt-1 text-xs text-slate-400">{item.description}</p>
                <p className="mt-4 text-2xl font-bold text-white">
                  {formatRupees(item.pricePaise)}
                </p>
              </div>

              <button
                type="button"
                disabled={payingId === item.id}
                onClick={() => handleBuy(item.id)}
                className="mt-5 w-full rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50 cursor-pointer"
              >
                {payingId === item.id ? 'Redirecting...' : 'Pay with TurrantPe'}
              </button>
            </div>
          ))}
        </section>

        {orders.length > 0 ? (
          <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <h2 className="text-sm font-semibold text-white">Recent Shop Orders</h2>
            <div className="mt-3 space-y-2">
              {orders.map((o) => (
                <div
                  key={o.orderId}
                  className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950 px-4 py-2.5 text-xs"
                >
                  <div>
                    <span className="font-mono text-white">{o.orderId}</span>
                    <span className="ml-2 text-slate-400">
                      {o.item?.name} · {formatRupees(o.amountPaise)}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    {o.status === 'PENDING' && o.checkoutUrl ? (
                      <a
                        href={o.checkoutUrl}
                        className="rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-500"
                      >
                        Complete Payment →
                      </a>
                    ) : null}
                    <span
                      className={`font-semibold ${
                        o.status === 'PAID'
                          ? 'text-emerald-400'
                          : o.status === 'REFUNDED'
                            ? 'text-sky-400'
                            : 'text-amber-400'
                      }`}
                    >
                      {o.status}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </main>
    </div>
  );
}
