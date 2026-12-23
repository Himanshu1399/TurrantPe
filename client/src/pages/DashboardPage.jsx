import { useEffect, useState } from 'react';
import { apiRequest, formatRupees, rupeesToPaise } from '../api.js';

const STATUS_BADGE = {
  SUCCESS: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  PENDING: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  REVERSED: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  FAILED: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
};

export default function DashboardPage({
  allOwnedAccounts,
  activeAccount,
  selectedAccountId,
  onSelectAccount,
  directory,
  ledgerEntries,
  onRefreshSession,
  onNotify,
}) {
  const [depositRupees, setDepositRupees] = useState('500');
  const [depositing, setDepositing] = useState(false);

  const [payForm, setPayForm] = useState({
    toVpa: '',
    rupees: '50',
    pin: '',
    note: '',
    idempotencyKey: crypto.randomUUID(),
  });
  const [paying, setPaying] = useState(false);

  const [newVpa, setNewVpa] = useState('');
  const [merchantForm, setMerchantForm] = useState({
    businessName: '',
    mcc: '5814',
    vpa: '',
  });

  // Money Trail modal state
  const [trailData, setTrailData] = useState(null);
  const [trailLoading, setTrailLoading] = useState(false);

  // Dev-only Chaos Mode state
  const [chaos, setChaos] = useState({
    creditBankFails: false,
    slowResponseMs: 0,
    stopAfterDebit: false,
  });

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    apiRequest('/api/dev/chaos')
      .then((d) => setChaos(d.chaos))
      .catch(() => {});
  }, []);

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

  async function openMoneyTrail(paymentId) {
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

  const recipients = directory.filter((d) => d.vpa !== activeAccount?.vpa);

  async function handleDeposit(e) {
    e.preventDefault();
    if (!activeAccount) return;
    setDepositing(true);
    try {
      const amountPaise = rupeesToPaise(depositRupees);
      await apiRequest(`/api/accounts/${activeAccount.id}/deposit`, {
        method: 'POST',
        body: JSON.stringify({ amountPaise }),
      });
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
    setPaying(true);
    try {
      const amountPaise = rupeesToPaise(payForm.rupees);
      const data = await apiRequest('/api/payments', {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: payForm.idempotencyKey,
          fromAccountId: activeAccount.id,
          toVpa: payForm.toVpa,
          amountPaise,
          pin: payForm.pin,
          note: payForm.note,
        }),
      });
      onNotify(
        'success',
        data.idempotentReplay
          ? `Idempotent replay: payment ${data.payment.id} already processed.`
          : `Paid ${formatRupees(amountPaise)} to ${payForm.toVpa}.`
      );
      setPayForm((prev) => ({
        ...prev,
        pin: '',
        note: '',
        idempotencyKey: crypto.randomUUID(),
      }));
      await onRefreshSession();
    } catch (err) {
      onNotify('error', err.message);
      await onRefreshSession();
    } finally {
      setPaying(false);
    }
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

  return (
    <div className="space-y-6">
      {/* Balance + Deposit Mode Card */}
      <section className="rounded-2xl border border-slate-800 bg-gradient-to-br from-slate-900 to-slate-900/50 p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Active Wallet Balance
            </p>
            {activeAccount ? (
              <>
                <p className="mt-1 text-3xl font-bold text-white">
                  {formatRupees(activeAccount.balance_paise)}
                </p>
                <p className="mt-1 text-sm text-indigo-300">
                  {activeAccount.vpa}{' '}
                  <span className="ml-1 rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                    {activeAccount.kind}
                  </span>
                </p>
              </>
            ) : (
              <p className="mt-1 text-sm text-slate-400">No active VPA account found.</p>
            )}
          </div>

          {activeAccount ? (
            <form onSubmit={handleDeposit} className="flex items-center gap-2">
              <input
                type="number"
                min="1"
                step="0.01"
                required
                value={depositRupees}
                onChange={(e) => setDepositRupees(e.target.value)}
                className="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
              <button
                type="submit"
                disabled={depositing}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
              >
                {depositing ? 'Depositing...' : '+ Deposit ₹'}
              </button>
            </form>
          ) : null}
        </div>

        {allOwnedAccounts.length > 1 ? (
          <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-800 pt-4">
            {allOwnedAccounts.map((acc) => (
              <button
                key={acc.id}
                type="button"
                onClick={() => onSelectAccount(acc.id)}
                className={`rounded-full px-3 py-1 text-xs font-medium cursor-pointer ${
                  (selectedAccountId || activeAccount?.id) === acc.id
                    ? 'bg-indigo-600 text-white'
                    : 'border border-slate-700 bg-slate-950 text-slate-300 hover:border-indigo-500'
                }`}
              >
                {acc.vpa} ({acc.kind}) · {formatRupees(acc.balance_paise)}
              </button>
            ))}
          </div>
        ) : null}
      </section>

      {/* Chaos Mode (Development Only) */}
      {import.meta.env.DEV ? (
        <section className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-amber-300">
                Chaos Mode (Development Only)
              </h2>
              <p className="text-xs text-amber-200/70">
                Simulate bank failures or crashes between Step 1 (Debit) and Step 2 (Credit).
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => updateChaos({ creditBankFails: !chaos.creditBankFails })}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                  chaos.creditBankFails
                    ? 'border-rose-500 bg-rose-500/20 text-rose-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300'
                }`}
              >
                Credit Bank Fails: {chaos.creditBankFails ? 'ON' : 'OFF'}
              </button>
              <button
                type="button"
                onClick={() =>
                  updateChaos({ slowResponseMs: chaos.slowResponseMs > 0 ? 0 : 7000 })
                }
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                  chaos.slowResponseMs > 0
                    ? 'border-amber-500 bg-amber-500/20 text-amber-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300'
                }`}
              >
                Slow Credit (7s): {chaos.slowResponseMs > 0 ? 'ON' : 'OFF'}
              </button>
              <button
                type="button"
                onClick={() => updateChaos({ stopAfterDebit: !chaos.stopAfterDebit })}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium cursor-pointer ${
                  chaos.stopAfterDebit
                    ? 'border-rose-500 bg-rose-500/20 text-rose-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300'
                }`}
              >
                Stop After Debit: {chaos.stopAfterDebit ? 'ON' : 'OFF'}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {/* Send Money + Recent Contacts */}
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h2 className="text-base font-semibold text-white">Send Money</h2>
          <form onSubmit={handlePay} className="mt-4 space-y-3">
            <input
              required
              placeholder="Recipient VPA (e.g. chai@turrantpe)"
              value={payForm.toVpa}
              onChange={(e) => setPayForm({ ...payForm, toVpa: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
            />
            <div className="grid grid-cols-2 gap-3">
              <input
                type="number"
                min="0.01"
                step="0.01"
                required
                placeholder="Amount (₹)"
                value={payForm.rupees}
                onChange={(e) => setPayForm({ ...payForm, rupees: e.target.value })}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
              />
              <input
                required
                type="password"
                maxLength={4}
                pattern="\d{4}"
                placeholder="4-digit UPI PIN"
                value={payForm.pin}
                onChange={(e) => setPayForm({ ...payForm, pin: e.target.value })}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
              />
            </div>
            <input
              placeholder="Note (optional)"
              value={payForm.note}
              onChange={(e) => setPayForm({ ...payForm, note: e.target.value })}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
            />
            <button
              type="submit"
              disabled={!activeAccount || paying}
              className="w-full rounded-xl bg-indigo-600 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50 cursor-pointer"
            >
              {paying ? 'Processing 2-Step Transfer...' : `Pay ${payForm.rupees ? `₹${payForm.rupees}` : ''}`}
            </button>
          </form>
        </section>

        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h2 className="text-base font-semibold text-white">Recent & Quick Pay</h2>
          <p className="mt-1 text-xs text-slate-400">
            People and merchants you have previously transacted with.
          </p>
          <div className="mt-4 max-h-64 space-y-2 overflow-y-auto">
            {recipients.length === 0 ? (
              <p className="text-xs text-slate-500">
                No recent transactions yet. Enter a UPI ID on the left to make your first payment.
              </p>
            ) : (
              recipients.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setPayForm((prev) => ({ ...prev, toVpa: r.vpa }))}
                  className="flex w-full items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 px-3.5 py-2.5 text-left hover:border-indigo-500 cursor-pointer"
                >
                  <div>
                    <p className="text-sm font-medium text-white">{r.label}</p>
                    <p className="text-xs text-indigo-300">{r.vpa}</p>
                  </div>
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                    {r.kind}
                  </span>
                </button>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Transaction History (click to view Money Trail) */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-white">
            Transaction History {activeAccount ? `(${activeAccount.vpa})` : ''}
          </h2>
          <span className="text-xs text-slate-400">Click any row to view Money Trail</span>
        </div>
        <div className="mt-4 space-y-2">
          {ledgerEntries.length === 0 ? (
            <p className="text-sm text-slate-500">No transactions yet.</p>
          ) : (
            ledgerEntries.map((entry) => {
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
              const statusClass =
                STATUS_BADGE[entry.payment_status] || STATUS_BADGE.SUCCESS;

              return (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => openMoneyTrail(entry.payment_id)}
                  className="flex w-full items-center justify-between rounded-xl border border-slate-800 bg-slate-950/70 px-4 py-3 text-left text-sm hover:border-indigo-500/60 cursor-pointer"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                          isCredit
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {entry.entry_type}
                      </span>
                      {entry.payment_status ? (
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${statusClass}`}
                        >
                          {entry.payment_status}
                        </span>
                      ) : null}
                      <span className="font-medium text-white">{title}</span>
                      {!isSystem && entry.counterparty_vpa ? (
                        <span className="text-xs text-indigo-300">({entry.counterparty_vpa})</span>
                      ) : null}
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      {!isSystem && entry.note ? `"${entry.note}" · ` : ''}
                      Balance after: {formatRupees(entry.balance_after_paise)} ·{' '}
                      {new Date(entry.created_at).toLocaleString()}
                    </p>
                  </div>
                  <span
                    className={`font-semibold ${
                      isCredit ? 'text-emerald-400' : 'text-rose-400'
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

      {/* Accounts & Merchants */}
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h2 className="text-base font-semibold text-white">Open Another Personal VPA</h2>
          <form onSubmit={handleCreateExtraAccount} className="mt-4 flex gap-2">
            <input
              required
              placeholder="New VPA (e.g. savings@turrantpe)"
              value={newVpa}
              onChange={(e) => setNewVpa(e.target.value)}
              className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 cursor-pointer"
            >
              Create
            </button>
          </form>
        </section>

        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h2 className="text-base font-semibold text-white">Register a Merchant</h2>
          <form onSubmit={handleCreateMerchant} className="mt-4 grid gap-2 sm:grid-cols-3">
            <input
              required
              placeholder="Business Name"
              value={merchantForm.businessName}
              onChange={(e) => setMerchantForm({ ...merchantForm, businessName: e.target.value })}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
            <input
              required
              placeholder="shop@turrantpe"
              value={merchantForm.vpa}
              onChange={(e) => setMerchantForm({ ...merchantForm, vpa: e.target.value })}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
            <button
              type="submit"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 cursor-pointer"
            >
              Register
            </button>
          </form>
        </section>
      </div>

      {/* Money Trail Timeline Modal */}
      {trailData || trailLoading ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-white">Money Trail Timeline</h3>
                {trailData?.payment ? (
                  <p className="text-xs text-slate-400">
                    {formatRupees(trailData.payment.amount_paise)} · Status:{' '}
                    <span className="font-semibold text-white">{trailData.payment.status}</span>
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setTrailData(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
              >
                Close
              </button>
            </div>

            {trailLoading ? (
              <p className="mt-6 text-sm text-slate-400">Loading timeline...</p>
            ) : trailData?.events?.length === 0 ? (
              <p className="mt-6 text-sm text-slate-400">
                No Money Trail events recorded for this entry.
              </p>
            ) : (
              <ol className="mt-6 space-y-4 border-l border-slate-700 pl-4">
                {trailData.events.map((ev) => (
                  <li key={ev.id} className="relative">
                    <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-indigo-500" />
                    <p className="text-xs font-semibold text-indigo-300">{ev.step}</p>
                    <p className="text-sm text-white">{ev.message}</p>
                    <p className="text-[11px] text-slate-400">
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
