import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { apiRequest, formatRupees } from '../api.js';

const INPUT_CLASS =
  'w-full rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] focus-visible:border-[#00baf2]';

export default function CheckoutPage({ allOwnedAccounts, onRefreshSession, onNotify }) {
  const { requestId } = useParams();
  const [checkout, setCheckout] = useState(null);
  const [loading, setLoading] = useState(true);
  const [fromAccountId, setFromAccountId] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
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
    setError('');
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

      if (checkout?.redirectUrl && /^https?:\/\//i.test(checkout.redirectUrl)) {
        setTimeout(() => {
          window.location.href = checkout.redirectUrl;
        }, 800);
      }
    } catch (err) {
      setError(err.message);
      await loadCheckout();
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return <div className="py-16 text-center text-sm text-slate-600">Loading checkout...</div>;
  }

  if (!checkout) {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm">
        <p className="text-sm font-medium text-rose-700">Payment request not found.</p>
        <Link
          to="/"
          className="mt-4 inline-block text-xs font-semibold text-[#002970] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] rounded"
        >
          Go to Home
        </Link>
      </div>
    );
  }

  const isPending = checkout.status === 'PENDING';
  const safeRedirectUrl =
    typeof checkout.redirectUrl === 'string' && /^https?:\/\//i.test(checkout.redirectUrl)
      ? checkout.redirectUrl
      : null;

  const statusMessages = {
    PAID: 'Payment completed. You can return to the shop now.',
    EXPIRED: 'This payment request has expired.',
    REFUNDED: 'This payment has been refunded.',
  };

  return (
    <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-7">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-wider text-[#00baf2]">
            TurrantPe Checkout
          </p>
          <h2 className="mt-1 truncate text-xl font-bold text-[#002970]">
            {checkout.businessName}
          </h2>
          <p className="truncate text-xs text-slate-600">{checkout.merchantVpa}</p>
        </div>
        <span
          className={`shrink-0 rounded-full px-3 py-1 text-xs font-semibold ${
            checkout.status === 'PAID'
              ? 'bg-emerald-100 text-emerald-800'
              : checkout.status === 'PENDING'
                ? 'bg-amber-100 text-amber-800'
                : 'bg-rose-100 text-rose-800'
          }`}
        >
          {checkout.status}
        </span>
      </div>

      <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-slate-600">Order ID</span>
          <span className="truncate font-mono text-xs font-semibold text-slate-900">
            {checkout.orderId}
          </span>
        </div>
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-xs text-slate-600">Amount</span>
          <span className="text-2xl font-bold text-[#002970]">
            {formatRupees(checkout.amountPaise)}
          </span>
        </div>
        {checkout.note ? (
          <p className="mt-2 text-xs text-slate-600">Note: {checkout.note}</p>
        ) : null}
        <p className="mt-2 text-[11px] text-slate-500">
          Expires: {new Date(checkout.expiresAt).toLocaleString()}
        </p>
      </div>

      {isPending ? (
        <form onSubmit={handleApprove} className="mt-5 space-y-4">
          {allOwnedAccounts.length > 1 ? (
            <div>
              <label
                htmlFor="checkout-from"
                className="mb-1.5 block text-xs font-semibold text-slate-700"
              >
                Pay From Account
              </label>
              <select
                id="checkout-from"
                value={fromAccountId}
                onChange={(e) => setFromAccountId(e.target.value)}
                className={INPUT_CLASS}
              >
                {allOwnedAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.vpa} ({acc.kind})
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div>
            <label
              htmlFor="checkout-pin"
              className="mb-1.5 block text-xs font-semibold text-slate-700"
            >
              4-digit UPI PIN
            </label>
            <input
              id="checkout-pin"
              required
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              pattern="\d{4}"
              placeholder="••••"
              value={pin}
              onChange={(e) => {
                setError('');
                setPin(e.target.value.replace(/\D/g, '').slice(0, 4));
              }}
              className={INPUT_CLASS}
            />
          </div>

          {error ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800"
            >
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
              <span>{error}</span>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting || pin.length !== 4}
            className="w-full rounded-xl bg-[#00baf2] py-2.5 text-sm font-bold text-slate-950 hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#002970] cursor-pointer"
          >
            {submitting
              ? 'Approving...'
              : `Approve & Pay ${formatRupees(checkout.amountPaise)}`}
          </button>

          {safeRedirectUrl ? (
            <div className="text-center">
              <a
                href={safeRedirectUrl}
                className="inline-block text-xs font-semibold text-slate-600 hover:text-[#002970] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] rounded"
              >
                Cancel and return to shop
              </a>
            </div>
          ) : null}
        </form>
      ) : (
        <div className="mt-5 space-y-3 text-center">
          <p className="text-xs font-medium text-slate-600">
            {statusMessages[checkout.status] || `Payment status: ${checkout.status}`}
          </p>
          {safeRedirectUrl ? (
            <a
              href={safeRedirectUrl}
              className="inline-block rounded-xl bg-[#002970] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2]"
            >
              Return to shop
            </a>
          ) : (
            <Link
              to="/"
              className="inline-block rounded-xl bg-[#002970] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2]"
            >
              Back to Home
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
