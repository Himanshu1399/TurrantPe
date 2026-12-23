import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { apiRequest, formatRupees } from '../api.js';

export default function CheckoutPage({ allOwnedAccounts, onRefreshSession, onNotify }) {
  const { requestId } = useParams();
  const [searchParams] = useSearchParams();
  const redirectUrl = searchParams.get('redirectUrl');
  const [checkout, setCheckout] = useState(null);
  const [loading, setLoading] = useState(true);
  const [fromAccountId, setFromAccountId] = useState('');
  const [pin, setPin] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function loadCheckout() {
    setLoading(true);
    try {
      const data = await apiRequest(`/api/checkout/${requestId}`);
      setCheckout(data.checkout);
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadCheckout();
  }, [requestId]);

  useEffect(() => {
    if (!fromAccountId && allOwnedAccounts.length > 0) {
      setFromAccountId(allOwnedAccounts[0].id);
    }
  }, [allOwnedAccounts, fromAccountId]);

  async function handleApprove(e) {
    e.preventDefault();
    setSubmitting(true);
    try {
      const data = await apiRequest(`/api/checkout/${requestId}/approve`, {
        method: 'POST',
        body: JSON.stringify({
          fromAccountId: fromAccountId || undefined,
          pin,
        }),
      });
      setPin('');
      onNotify(
        'success',
        `Paid ${formatRupees(data.paymentRequest.amount_paise)} for order ${data.paymentRequest.order_id}.`
      );
      await loadCheckout();
      await onRefreshSession();

      if (redirectUrl && /^https?:\/\//i.test(redirectUrl)) {
        setTimeout(() => {
          window.location.href = redirectUrl;
        }, 800);
      }
    } catch (err) {
      onNotify('error', err.message);
      await loadCheckout();
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return <div className="py-16 text-center text-sm text-slate-400">Loading checkout...</div>;
  }

  if (!checkout) {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-slate-800 bg-slate-900/70 p-6 text-center">
        <p className="text-sm text-rose-300">Payment request not found.</p>
        <Link to="/" className="mt-4 inline-block text-xs text-indigo-400 hover:underline">
          Go to Dashboard
        </Link>
      </div>
    );
  }

  const isPending = checkout.status === 'PENDING';

  return (
    <div className="mx-auto max-w-md rounded-2xl border border-slate-800 bg-slate-900/80 p-6 shadow-2xl">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-indigo-400">
            TurrantPe Checkout
          </p>
          <h2 className="mt-1 text-xl font-bold text-white">{checkout.businessName}</h2>
          <p className="text-xs text-slate-400">{checkout.merchantVpa}</p>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold ${
            checkout.status === 'PAID'
              ? 'bg-emerald-500/20 text-emerald-300'
              : checkout.status === 'PENDING'
                ? 'bg-amber-500/20 text-amber-300'
                : 'bg-rose-500/20 text-rose-300'
          }`}
        >
          {checkout.status}
        </span>
      </div>

      <div className="mt-5 rounded-xl border border-slate-800 bg-slate-950 p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs text-slate-400">Order ID</span>
          <span className="font-mono text-xs text-white">{checkout.orderId}</span>
        </div>
        <div className="mt-2 flex items-center justify-between">
          <span className="text-xs text-slate-400">Amount</span>
          <span className="text-2xl font-bold text-white">
            {formatRupees(checkout.amountPaise)}
          </span>
        </div>
        {checkout.note ? (
          <p className="mt-2 text-xs text-slate-400">Note: {checkout.note}</p>
        ) : null}
        <p className="mt-2 text-[11px] text-slate-500">
          Expires: {new Date(checkout.expiresAt).toLocaleString()}
        </p>
      </div>

      {isPending ? (
        <form onSubmit={handleApprove} className="mt-5 space-y-3">
          {allOwnedAccounts.length > 1 ? (
            <select
              value={fromAccountId}
              onChange={(e) => setFromAccountId(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            >
              {allOwnedAccounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  Pay from {acc.vpa} ({formatRupees(acc.balance_paise)})
                </option>
              ))}
            </select>
          ) : null}

          <input
            required
            type="password"
            maxLength={4}
            pattern="\d{4}"
            placeholder="Enter 4-digit UPI PIN to approve"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
          />

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50 cursor-pointer"
          >
            {submitting
              ? 'Approving...'
              : `Approve & Pay ${formatRupees(checkout.amountPaise)}`}
          </button>
        </form>
      ) : (
        <div className="mt-5 text-center">
          <Link
            to="/"
            className="inline-block rounded-xl bg-slate-800 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700"
          >
            Back to Dashboard
          </Link>
        </div>
      )}
    </div>
  );
}
