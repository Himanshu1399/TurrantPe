import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  AtSign,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  PlusCircle,
  RotateCcw,
  Store,
  Users,
  Wrench,
  XCircle,
} from 'lucide-react';
import { apiRequest, formatRupees, rupeesToPaise } from '../api.js';

const STATUS_BADGE = {
  SUCCESS: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  PENDING: 'bg-amber-50 text-amber-800 border-amber-200',
  REVERSED: 'bg-sky-50 text-sky-800 border-sky-200',
  FAILED: 'bg-rose-50 text-rose-800 border-rose-200',
};

const INPUT_CLASS =
  'w-full rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] focus-visible:border-[#00baf2]';

export default function DashboardPage({
  allOwnedAccounts,
  activeAccount,
  selectedAccountId,
  onSelectAccount,
  directory,
  ledgerEntries = [],
  liveTick,
  merchants = [],
  onRefreshSession,
  onNotify,
}) {
  const [copiedVpa, setCopiedVpa] = useState(false);

  // Balance is masked until unlocked with the 4-digit UPI PIN
  const [revealedBalance, setRevealedBalance] = useState(null);
  const [showBalancePinModal, setShowBalancePinModal] = useState(false);
  const [balancePin, setBalancePin] = useState('');
  const [balanceError, setBalanceError] = useState('');
  const [checkingBalance, setCheckingBalance] = useState(false);

  // Active quick action tab: 'pay' | 'contacts' | 'deposit' | 'manage'
  const [activeSection, setActiveSection] = useState('pay');

  const [depositRupees, setDepositRupees] = useState('500');
  const [depositing, setDepositing] = useState(false);

  const [payForm, setPayForm] = useState({
    toVpa: '',
    rupees: '',
    pin: '',
    note: '',
    idempotencyKey: crypto.randomUUID(),
  });
  const [payError, setPayError] = useState('');
  const [paying, setPaying] = useState(false);
  const [paymentResult, setPaymentResult] = useState(null);

  const [newVpa, setNewVpa] = useState('');
  const [merchantForm, setMerchantForm] = useState({
    businessName: '',
    mcc: '5814',
    vpa: '',
  });
  const [webhookUrlInput, setWebhookUrlInput] = useState('http://localhost:5005/webhook');
  const [redirectUrlInput, setRedirectUrlInput] = useState('http://localhost:5174');
  const [newCreds, setNewCreds] = useState(null);

  // Money Trail modal
  const [trailData, setTrailData] = useState(null);
  const [trailLoading, setTrailLoading] = useState(false);

  // Collapsed Developer tools (Chaos Mode)
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [chaos, setChaos] = useState({
    creditBankFails: false,
    slowResponseMs: 0,
    stopAfterDebit: false,
  });

  useEffect(() => {
    setRevealedBalance(null);
  }, [activeAccount?.id]);

  useEffect(() => {
    if (revealedBalance !== null && activeAccount?.balance_paise !== undefined) {
      setRevealedBalance(activeAccount.balance_paise);
    }
  }, [activeAccount?.balance_paise]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    apiRequest('/api/dev/chaos')
      .then((d) => setChaos(d.chaos))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const openPaymentId = trailData?.payment?.id;
    if (!openPaymentId) return;
    apiRequest(`/api/payments/${openPaymentId}/trail`)
      .then((data) => setTrailData(data))
      .catch(() => {});
  }, [liveTick]);

  async function handleCopyVpa() {
    if (!activeAccount?.vpa) return;
    try {
      await navigator.clipboard.writeText(activeAccount.vpa);
      setCopiedVpa(true);
      setTimeout(() => setCopiedVpa(false), 1800);
    } catch {
      onNotify('error', 'Could not copy UPI ID');
    }
  }

  async function openMoneyTrail(paymentId) {
    if (!paymentId) return;
    setTrailLoading(true);
    try {
      const data = await apiRequest(`/api/payments/${paymentId}/trail`);
      setTrailData(data);
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setTrailLoading(false);
    }
  }

  async function updateChaos(patch) {
    try {
      const data = await apiRequest('/api/dev/chaos', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
      setChaos(data.chaos);
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  async function handleCheckBalance(e) {
    e.preventDefault();
    if (!activeAccount) return;
    setBalanceError('');
    setCheckingBalance(true);
    try {
      const data = await apiRequest(`/api/accounts/${activeAccount.id}/check-balance`, {
        method: 'POST',
        body: JSON.stringify({ pin: balancePin }),
      });
      setRevealedBalance(data.balancePaise);
      setBalancePin('');
      setShowBalancePinModal(false);
    } catch (err) {
      setBalanceError(err.message);
    } finally {
      setCheckingBalance(false);
    }
  }

  async function handleDeposit(e) {
    e.preventDefault();
    if (!activeAccount) return;
    setDepositing(true);
    try {
      const amountPaise = rupeesToPaise(depositRupees);
      const data = await apiRequest(`/api/accounts/${activeAccount.id}/deposit`, {
        method: 'POST',
        body: JSON.stringify({ amountPaise }),
      });
      if (revealedBalance !== null) {
        setRevealedBalance(data.account.balance_paise);
      }
      onNotify('success', `Deposited ${formatRupees(amountPaise)} into ${activeAccount.vpa}.`);
      await onRefreshSession();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setDepositing(false);
    }
  }

  async function handlePay(e) {
    e.preventDefault();
    if (!activeAccount) return;
    setPayError('');

    const amountPaise = rupeesToPaise(payForm.rupees);
    if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
      setPayError('Enter a valid amount greater than ₹0.');
      return;
    }
    if (!/^\d{4}$/.test(payForm.pin)) {
      setPayError('Enter your 4-digit UPI PIN.');
      return;
    }

    setPaying(true);
    const targetVpa = payForm.toVpa.trim().toLowerCase();

    try {
      const data = await apiRequest('/api/payments', {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: payForm.idempotencyKey,
          fromAccountId: activeAccount.id,
          toVpa: targetVpa,
          amountPaise,
          pin: payForm.pin,
          note: payForm.note,
        }),
      });
      setPaymentResult({
        ok: true,
        amountPaise,
        toVpa: targetVpa,
        paymentId: data.payment?.id || null,
        status: data.payment?.status || 'SUCCESS',
        message: data.idempotentReplay
          ? 'Payment was already processed (idempotent replay).'
          : 'Payment completed successfully.',
      });
      setPayForm((prev) => ({
        ...prev,
        rupees: '',
        pin: '',
        note: '',
        idempotencyKey: crypto.randomUUID(),
      }));
      await onRefreshSession();
    } catch (err) {
      setPayError(err.message);
      setPaymentResult({
        ok: false,
        amountPaise,
        toVpa: targetVpa,
        paymentId: null,
        status: 'FAILED',
        message: err.message,
      });
      await onRefreshSession();
    } finally {
      setPaying(false);
    }
  }

  function resetPaymentResult() {
    setPaymentResult(null);
    setPayError('');
  }

  async function handleCreateExtraAccount(e) {
    e.preventDefault();
    try {
      const { account } = await apiRequest('/api/accounts', {
        method: 'POST',
        body: JSON.stringify({ vpa: newVpa }),
      });
      setNewVpa('');
      onSelectAccount(account.id);
      onNotify('success', `Opened ${account.vpa}.`);
      await onRefreshSession();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  async function handleCreateMerchant(e) {
    e.preventDefault();
    try {
      const { merchant, account } = await apiRequest('/api/merchants', {
        method: 'POST',
        body: JSON.stringify(merchantForm),
      });
      setMerchantForm({ businessName: '', mcc: '5814', vpa: '' });
      onSelectAccount(account.id);
      onNotify('success', `Registered merchant "${merchant.business_name}" (${account.vpa}).`);
      await onRefreshSession();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  async function handleGenerateCredentials(merchantId) {
    try {
      const { credentials } = await apiRequest(`/api/merchants/${merchantId}/credentials`, {
        method: 'POST',
        body: JSON.stringify({
          webhookUrl: webhookUrlInput,
          redirectUrl: redirectUrlInput,
        }),
      });
      setNewCreds(credentials);
      onNotify('success', 'Generated new API key (copy it now — it will not be shown again).');
      await onRefreshSession();
    } catch (err) {
      onNotify('error', err.message);
    }
  }

  const recipients = directory.filter((d) => d.vpa !== activeAccount?.vpa);
  const latestTransactions = ledgerEntries.slice(0, 5);
  const canSubmitPay =
    Boolean(activeAccount) &&
    !paying &&
    payForm.toVpa.trim().length > 0 &&
    Number(payForm.rupees) > 0 &&
    /^\d{4}$/.test(payForm.pin);

  function renderPaymentForm({ readOnlyRecipient = false } = {}) {
    if (paymentResult) {
      return (
        <div
          className={`rounded-2xl border p-6 ${
            paymentResult.ok
              ? 'border-emerald-200 bg-emerald-50/70'
              : 'border-rose-200 bg-rose-50/70'
          }`}
        >
          <div className="flex items-start gap-3">
            {paymentResult.ok ? (
              <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-emerald-700" />
            ) : (
              <XCircle className="mt-0.5 h-6 w-6 shrink-0 text-rose-700" />
            )}
            <div className="min-w-0 flex-1">
              <p className="text-xs font-bold uppercase tracking-wider text-slate-600">
                {paymentResult.status}
              </p>
              <h3 className="mt-1 text-2xl font-bold text-slate-900">
                {formatRupees(paymentResult.amountPaise)}
              </h3>
              <p className="mt-1 text-sm text-slate-700">
                To <span className="font-semibold text-[#002970]">{paymentResult.toVpa}</span>
              </p>
              <p className="mt-1 text-xs text-slate-600">{paymentResult.message}</p>
              {paymentResult.paymentId ? (
                <p className="mt-2 break-all font-mono text-[11px] text-slate-500">
                  Transaction ID: {paymentResult.paymentId}
                </p>
              ) : null}

              <div className="mt-4 flex flex-wrap gap-2">
                {paymentResult.paymentId ? (
                  <button
                    type="button"
                    onClick={() => openMoneyTrail(paymentResult.paymentId)}
                    className="rounded-xl bg-[#002970] px-4 py-2 text-xs font-semibold text-white hover:bg-[#001d52] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
                  >
                    View Money Trail
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={resetPaymentResult}
                  className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
                >
                  New Payment
                </button>
              </div>
            </div>
          </div>
        </div>
      );
    }

    return (
      <form onSubmit={handlePay} className="mt-4 space-y-4">
        <div>
          <label
            htmlFor="pay-recipient"
            className="mb-1.5 block text-xs font-semibold text-slate-700"
          >
            Recipient UPI ID
          </label>
          <input
            id="pay-recipient"
            required
            readOnly={readOnlyRecipient}
            placeholder={readOnlyRecipient ? 'Select a contact first' : 'e.g. chai@turrantpe'}
            value={payForm.toVpa}
            onChange={(e) => {
              setPayError('');
              setPayForm({ ...payForm, toVpa: e.target.value });
            }}
            className={
              readOnlyRecipient
                ? 'w-full rounded-xl border border-slate-200 bg-slate-100 px-3.5 py-2.5 text-sm text-slate-700'
                : INPUT_CLASS
            }
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="pay-amount"
              className="mb-1.5 block text-xs font-semibold text-slate-700"
            >
              Amount
            </label>
            <div className="relative">
              <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-sm font-semibold text-slate-500">
                ₹
              </span>
              <input
                id="pay-amount"
                type="number"
                min="0.01"
                step="0.01"
                required
                placeholder="0.00"
                value={payForm.rupees}
                onChange={(e) => {
                  setPayError('');
                  setPayForm({ ...payForm, rupees: e.target.value });
                }}
                className={`${INPUT_CLASS} pl-8`}
              />
            </div>
          </div>

          <div>
            <label htmlFor="pay-pin" className="mb-1.5 block text-xs font-semibold text-slate-700">
              4-digit UPI PIN
            </label>
            <input
              id="pay-pin"
              required
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              pattern="\d{4}"
              placeholder="••••"
              value={payForm.pin}
              onChange={(e) => {
                setPayError('');
                setPayForm({ ...payForm, pin: e.target.value.replace(/\D/g, '').slice(0, 4) });
              }}
              className={INPUT_CLASS}
            />
          </div>
        </div>

        <div>
          <label htmlFor="pay-note" className="mb-1.5 block text-xs font-semibold text-slate-700">
            Note (optional)
          </label>
          <input
            id="pay-note"
            placeholder="What is this for?"
            value={payForm.note}
            onChange={(e) => setPayForm({ ...payForm, note: e.target.value })}
            className={INPUT_CLASS}
          />
        </div>

        {payError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800"
          >
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
            <span>{payError}</span>
          </div>
        ) : null}

        <button
          type="submit"
          disabled={!canSubmitPay}
          className="w-full rounded-xl bg-[#00baf2] py-2.5 text-sm font-bold text-slate-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#002970] cursor-pointer"
        >
          {paying
            ? 'Processing Payment...'
            : payForm.rupees
              ? `Pay ₹${payForm.rupees}`
              : 'Pay Now'}
        </button>
      </form>
    );
  }

  return (
    <div className="space-y-6">
      {/* Single Top Wallet Card */}
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-xs font-medium text-slate-500">UPI ID</span>
            <span className="truncate text-sm font-bold text-[#002970]">
              {activeAccount?.vpa || 'No VPA'}
            </span>
            {activeAccount?.vpa ? (
              <button
                type="button"
                onClick={handleCopyVpa}
                aria-label="Copy UPI ID"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
              >
                {copiedVpa ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            ) : null}
          </div>

          {allOwnedAccounts.length > 1 ? (
            <select
              aria-label="Select active account"
              value={selectedAccountId || activeAccount?.id || ''}
              onChange={(e) => onSelectAccount(e.target.value)}
              className="max-w-full rounded-xl border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2]"
            >
              {allOwnedAccounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.vpa} ({acc.kind})
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-medium text-slate-500">Account Balance</p>
            {revealedBalance !== null ? (
              <p className="mt-1 text-2xl font-bold text-slate-900">
                {formatRupees(revealedBalance)}
              </p>
            ) : (
              <p className="mt-1 text-xl font-bold tracking-widest text-slate-400">₹ ••••••</p>
            )}
          </div>

          {revealedBalance !== null ? (
            <button
              type="button"
              onClick={() => setRevealedBalance(null)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
            >
              <EyeOff className="h-4 w-4" />
              <span>Hide Balance</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={!activeAccount}
              onClick={() => {
                setBalanceError('');
                setShowBalancePinModal(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#002970] px-4 py-2 text-xs font-semibold text-white hover:bg-[#001d52] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
            >
              <Eye className="h-4 w-4" />
              <span>Show Balance</span>
            </button>
          )}
        </div>

        {/* 4-Icon Quick Action Grid */}
        <div className="mt-5 grid grid-cols-4 gap-2 border-t border-slate-100 pt-5 text-center">
          {[
            { id: 'pay', label: 'To UPI ID', Icon: AtSign },
            { id: 'contacts', label: 'Contacts', Icon: Users },
            { id: 'deposit', label: 'Deposit ₹', Icon: PlusCircle },
            { id: 'manage', label: 'Merchant', Icon: Store },
          ].map(({ id, label, Icon }) => {
            const active = activeSection === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setActiveSection(id);
                  setPaymentResult(null);
                  setPayError('');
                }}
                className={`flex flex-col items-center gap-1.5 rounded-xl p-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer ${
                  active ? 'bg-sky-50 ring-2 ring-[#00baf2]' : 'hover:bg-slate-50'
                }`}
              >
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[#002970] text-white shadow-xs">
                  <Icon className="h-5 w-5" />
                </span>
                <span className="text-[11px] font-semibold text-slate-700 leading-tight">
                  {label}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Active Action Section */}
      {activeSection === 'pay' ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
          <h2 className="text-base font-bold text-[#002970]">Pay to UPI ID</h2>
          <p className="mt-1 text-xs text-slate-500">
            Send money directly to any @turrantpe UPI ID.
          </p>
          {renderPaymentForm()}
        </section>
      ) : activeSection === 'contacts' ? (
        <div className="grid gap-6 md:grid-cols-2">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <h2 className="text-base font-bold text-[#002970]">Quick Contacts</h2>
            <p className="mt-1 text-xs text-slate-500">
              People and merchants you have previously transacted with.
            </p>
            <div className="mt-4 max-h-64 space-y-2 overflow-y-auto">
              {recipients.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No recent contacts yet. Pay someone using "To UPI ID" first.
                </p>
              ) : (
                recipients.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => {
                      setPaymentResult(null);
                      setPayError('');
                      setPayForm((prev) => ({ ...prev, toVpa: r.vpa }));
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer ${
                      payForm.toVpa === r.vpa
                        ? 'border-[#00baf2] bg-sky-50'
                        : 'border-slate-200 bg-slate-50 hover:border-[#00baf2]'
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900">{r.label}</p>
                      <p className="truncate text-xs text-[#002970]">{r.vpa}</p>
                    </div>
                    <span className="shrink-0 rounded bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-600 shadow-xs">
                      {r.kind}
                    </span>
                  </button>
                ))
              )}
            </div>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <h2 className="text-base font-bold text-[#002970]">
              {payForm.toVpa ? `Pay ${payForm.toVpa}` : 'Select a Contact'}
            </h2>
            {renderPaymentForm({ readOnlyRecipient: true })}
          </section>
        </div>
      ) : activeSection === 'deposit' ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
          <h2 className="text-base font-bold text-[#002970]">Deposit Test Funds</h2>
          <p className="mt-1 text-xs text-slate-500">
            Adds simulated rupees to {activeAccount?.vpa} backed by a SYSTEM debit in the ledger.
          </p>
          <form onSubmit={handleDeposit} className="mt-4 space-y-3">
            <div>
              <label
                htmlFor="deposit-amount"
                className="mb-1.5 block text-xs font-semibold text-slate-700"
              >
                Amount
              </label>
              <div className="relative max-w-xs">
                <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-sm font-semibold text-slate-500">
                  ₹
                </span>
                <input
                  id="deposit-amount"
                  type="number"
                  min="1"
                  step="0.01"
                  required
                  value={depositRupees}
                  onChange={(e) => setDepositRupees(e.target.value)}
                  className={`${INPUT_CLASS} pl-8`}
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={depositing || !activeAccount}
              className="rounded-xl bg-[#002970] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
            >
              {depositing ? 'Depositing...' : '+ Deposit ₹'}
            </button>
          </form>
        </section>
      ) : (
        <div className="grid gap-6 md:grid-cols-2">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <h2 className="text-base font-bold text-[#002970]">Open Personal VPA</h2>
            <form onSubmit={handleCreateExtraAccount} className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="extra-vpa"
                  className="mb-1.5 block text-xs font-semibold text-slate-700"
                >
                  New UPI ID
                </label>
                <input
                  id="extra-vpa"
                  required
                  placeholder="e.g. savings@turrantpe"
                  value={newVpa}
                  onChange={(e) => setNewVpa(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <button
                type="submit"
                className="w-full rounded-xl bg-[#002970] py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
              >
                Create VPA
              </button>
            </form>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <h2 className="text-base font-bold text-[#002970]">Register Merchant</h2>
            <form onSubmit={handleCreateMerchant} className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="merch-name"
                  className="mb-1.5 block text-xs font-semibold text-slate-700"
                >
                  Business Name
                </label>
                <input
                  id="merch-name"
                  required
                  placeholder="e.g. Chai Point"
                  value={merchantForm.businessName}
                  onChange={(e) =>
                    setMerchantForm({ ...merchantForm, businessName: e.target.value })
                  }
                  className={INPUT_CLASS}
                />
              </div>
              <div>
                <label
                  htmlFor="merch-vpa"
                  className="mb-1.5 block text-xs font-semibold text-slate-700"
                >
                  Merchant UPI ID
                </label>
                <input
                  id="merch-vpa"
                  required
                  placeholder="e.g. shop@turrantpe"
                  value={merchantForm.vpa}
                  onChange={(e) => setMerchantForm({ ...merchantForm, vpa: e.target.value })}
                  className={INPUT_CLASS}
                />
              </div>
              <button
                type="submit"
                className="w-full rounded-xl bg-[#002970] py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
              >
                Register Merchant
              </button>
            </form>

            {merchants.length > 0 ? (
              <div className="mt-5 space-y-3 border-t border-slate-100 pt-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="webhook-url"
                      className="mb-1 block text-xs font-semibold text-slate-700"
                    >
                      Webhook URL
                    </label>
                    <input
                      id="webhook-url"
                      placeholder="http://localhost:5005/webhook"
                      value={webhookUrlInput}
                      onChange={(e) => setWebhookUrlInput(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="redirect-url"
                      className="mb-1 block text-xs font-semibold text-slate-700"
                    >
                      Redirect URL
                    </label>
                    <input
                      id="redirect-url"
                      placeholder="http://localhost:5174"
                      value={redirectUrlInput}
                      onChange={(e) => setRedirectUrlInput(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                </div>
                {merchants.map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs"
                  >
                    <div className="min-w-0">
                      <span className="font-semibold text-slate-900">{m.business_name}</span>
                      <span className="ml-1.5 text-[#002970]">({m.vpa})</span>
                      {m.api_key_prefix ? (
                        <p className="mt-0.5 text-[11px] text-slate-500">
                          Key: {m.api_key_prefix}...
                        </p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleGenerateCredentials(m.id)}
                      className="shrink-0 rounded-lg bg-[#002970] px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-[#001d52] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
                    >
                      {m.api_key_prefix ? 'Rotate Key' : 'Generate Key'}
                    </button>
                  </div>
                ))}
                {newCreds ? (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                    <p className="font-semibold">Shown once — save these credentials:</p>
                    <p className="mt-1 break-all font-mono">API Key: {newCreds.apiKey}</p>
                    <p className="mt-1 break-all font-mono">
                      Webhook Secret: {newCreds.webhookSecret}
                    </p>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        </div>
      )}

      {/* Latest 5 Transactions (only on To UPI ID) */}
      {activeSection === 'pay' ? (
        <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-[#002970]">Recent Transactions</h2>
            <p className="text-xs text-slate-500">Latest 5 entries · Click any row for Money Trail</p>
          </div>
          <Link
            to="/history"
            className="shrink-0 rounded-lg bg-sky-50 px-3 py-1.5 text-xs font-semibold text-[#002970] hover:bg-sky-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2]"
          >
            View all →
          </Link>
        </div>

        <div className="mt-4 space-y-2">
          {latestTransactions.length === 0 ? (
            <p className="py-4 text-center text-xs text-slate-500">
              No transactions yet for this account.
            </p>
          ) : (
            latestTransactions.map((entry) => {
              const isCredit = entry.entry_type === 'CREDIT';
              const isSystem = entry.counterparty_type === 'SYSTEM';
              const isReversal = entry.payment_status === 'REVERSED' && isCredit && !isSystem;
              const title = isSystem
                ? 'Wallet Deposit'
                : isReversal
                  ? `Reversed from ${entry.counterparty_name}`
                  : isCredit
                    ? `Received from ${entry.counterparty_name}`
                    : `Paid to ${entry.counterparty_name}`;
              const statusClass = STATUS_BADGE[entry.payment_status] || STATUS_BADGE.SUCCESS;

              return (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => openMoneyTrail(entry.payment_id)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-left text-sm hover:border-[#00baf2] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                        isReversal
                          ? 'bg-sky-100 text-sky-700'
                          : isCredit
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-rose-100 text-rose-700'
                      }`}
                    >
                      {isReversal ? (
                        <RotateCcw className="h-4 w-4" />
                      ) : isCredit ? (
                        <ArrowDownLeft className="h-4 w-4" />
                      ) : (
                        <ArrowUpRight className="h-4 w-4" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-slate-900">{title}</p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                        {entry.payment_status ? (
                          <span
                            className={`rounded border px-1.5 py-0.2 font-semibold ${statusClass}`}
                          >
                            {entry.payment_status}
                          </span>
                        ) : null}
                        <span>
                          {new Date(entry.created_at).toLocaleDateString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                          })}
                        </span>
                      </div>
                    </div>
                  </div>

                  <span
                    className={`shrink-0 font-bold ${
                      isCredit ? 'text-emerald-700' : 'text-rose-700'
                    }`}
                  >
                    {isCredit ? '+' : '-'}
                    {formatRupees(entry.amount_paise)}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </section>
      ) : null}

      {/* Collapsed Developer Tools (Chaos Mode) */}
      {import.meta.env.DEV ? (
        <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
          <button
            type="button"
            onClick={() => setDevToolsOpen((o) => !o)}
            aria-expanded={devToolsOpen}
            className="flex w-full items-center justify-between px-5 py-3.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] rounded-2xl cursor-pointer"
          >
            <span className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700">
              <Wrench className="h-4 w-4 text-[#002970]" />
              <span>Developer tools</span>
            </span>
            {devToolsOpen ? (
              <ChevronUp className="h-4 w-4 text-slate-500" />
            ) : (
              <ChevronDown className="h-4 w-4 text-slate-500" />
            )}
          </button>

          {devToolsOpen ? (
            <div className="border-t border-slate-100 px-5 py-4">
              <p className="text-xs text-slate-600">
                Chaos Mode: simulate bank failures or crashes between Step 1 (Debit) and Step 2
                (Credit).
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => updateChaos({ creditBankFails: !chaos.creditBankFails })}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer ${
                    chaos.creditBankFails
                      ? 'border-rose-600 bg-rose-600 text-white'
                      : 'border-slate-300 bg-slate-50 text-slate-700'
                  }`}
                >
                  Credit Bank Fails: {chaos.creditBankFails ? 'ON' : 'OFF'}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateChaos({ slowResponseMs: chaos.slowResponseMs > 0 ? 0 : 7000 })
                  }
                  className={`rounded-lg border px-3 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer ${
                    chaos.slowResponseMs > 0
                      ? 'border-amber-600 bg-amber-500 text-white'
                      : 'border-slate-300 bg-slate-50 text-slate-700'
                  }`}
                >
                  Slow Credit (7s): {chaos.slowResponseMs > 0 ? 'ON' : 'OFF'}
                </button>
                <button
                  type="button"
                  onClick={() => updateChaos({ stopAfterDebit: !chaos.stopAfterDebit })}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer ${
                    chaos.stopAfterDebit
                      ? 'border-rose-600 bg-rose-600 text-white'
                      : 'border-slate-300 bg-slate-50 text-slate-700'
                  }`}
                >
                  Stop After Debit: {chaos.stopAfterDebit ? 'ON' : 'OFF'}
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* PIN Modal for Show Balance */}
      {showBalancePinModal ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl">
            <h3 className="text-base font-bold text-[#002970]">Enter UPI PIN</h3>
            <p className="mt-1 text-xs text-slate-600">
              Verify your 4-digit UPI PIN to view the balance for {activeAccount?.vpa}.
            </p>
            <form onSubmit={handleCheckBalance} className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="balance-pin"
                  className="mb-1.5 block text-xs font-semibold text-slate-700"
                >
                  4-digit UPI PIN
                </label>
                <input
                  id="balance-pin"
                  autoFocus
                  required
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={4}
                  pattern="\d{4}"
                  placeholder="••••"
                  value={balancePin}
                  onChange={(e) => {
                    setBalanceError('');
                    setBalancePin(e.target.value.replace(/\D/g, '').slice(0, 4));
                  }}
                  className={`${INPUT_CLASS} text-center text-lg tracking-widest`}
                />
              </div>

              {balanceError ? (
                <p role="alert" className="text-xs font-medium text-rose-700">
                  {balanceError}
                </p>
              ) : null}

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowBalancePinModal(false);
                    setBalancePin('');
                    setBalanceError('');
                  }}
                  className="flex-1 rounded-xl border border-slate-300 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={checkingBalance || balancePin.length !== 4}
                  className="flex-1 rounded-xl bg-[#002970] py-2.5 text-xs font-semibold text-white hover:bg-[#001d52] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
                >
                  {checkingBalance ? 'Verifying...' : 'Show Balance'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {/* Money Trail Timeline Modal */}
      {trailData || trailLoading ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-[#002970]">Money Trail Timeline</h3>
                {trailData?.payment ? (
                  <p className="text-xs text-slate-600">
                    {formatRupees(trailData.payment.amount_paise)} · Status:{' '}
                    <span className="font-semibold text-slate-900">{trailData.payment.status}</span>
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setTrailData(null)}
                className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
              >
                Close
              </button>
            </div>

            {trailLoading ? (
              <p className="mt-6 text-sm text-slate-500">Loading timeline...</p>
            ) : trailData?.events?.length === 0 ? (
              <p className="mt-6 text-sm text-slate-500">
                No Money Trail events recorded for this entry.
              </p>
            ) : (
              <ol className="mt-6 space-y-4 border-l-2 border-[#00baf2]/40 pl-4">
                {trailData.events.map((ev) => (
                  <li key={ev.id} className="relative">
                    <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-[#002970]" />
                    <p className="text-xs font-bold text-[#002970]">{ev.step}</p>
                    <p className="text-sm text-slate-800">{ev.message}</p>
                    <p className="text-[11px] text-slate-500">
                      {new Date(ev.created_at).toLocaleString()}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
