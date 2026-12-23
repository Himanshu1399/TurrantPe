import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest, formatRupees } from '../api.js';

const STATUS_BADGE = {
  SUCCESS: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  PENDING: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  REVERSED: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  FAILED: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
};

function getDateLabel(dateValue) {
  const d = new Date(dateValue);
  const now = new Date();
  const todayKey = now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  if (d.toDateString() === todayKey) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';

  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export default function HistoryPage({
  allOwnedAccounts,
  activeAccount,
  selectedAccountId,
  onSelectAccount,
  ledgerEntries,
  liveTick,
  onNotify,
}) {
  const [trailData, setTrailData] = useState(null);
  const [trailLoading, setTrailLoading] = useState(false);

  useEffect(() => {
    const openPaymentId = trailData?.payment?.id;
    if (!openPaymentId) return;
    apiRequest(`/api/payments/${openPaymentId}/trail`)
      .then((data) => setTrailData(data))
      .catch(() => {});
  }, [liveTick]);

  // Sort newest-first and group by calendar date
  const groupedByDate = useMemo(() => {
    const sorted = [...ledgerEntries].sort(
      (a, b) => new Date(b.created_at) - new Date(a.created_at)
    );

    const groups = [];
    const map = new Map();

    for (const entry of sorted) {
      const d = new Date(entry.created_at);
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate()
      ).padStart(2, '0')}`;
      if (!map.has(dateKey)) {
        const group = {
          dateKey,
          label: getDateLabel(entry.created_at),
          entries: [],
        };
        map.set(dateKey, group);
        groups.push(group);
      }
      map.get(dateKey).entries.push(entry);
    }

    return groups;
  }, [ledgerEntries]);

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

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-6">
        <div>
          <h2 className="text-lg font-bold text-white">Transaction History</h2>
          <p className="text-xs text-slate-400">
            Date-wise sorted ledger for {activeAccount?.vpa || 'your wallet'} · Click any row for
            Money Trail
          </p>
        </div>

        <Link
          to="/"
          className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
        >
          Back to Dashboard
        </Link>
      </div>

      {allOwnedAccounts.length > 1 ? (
        <div className="flex flex-wrap gap-2">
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

      {groupedByDate.length === 0 ? (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
          No transactions yet for this account.
        </div>
      ) : (
        <div className="space-y-6">
          {groupedByDate.map((group) => (
            <section
              key={group.dateKey}
              className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5"
            >
              <div className="mb-3 flex items-center justify-between border-b border-slate-800 pb-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-indigo-300">
                  {group.label}
                </h3>
                <span className="text-xs text-slate-500">
                  {group.entries.length} {group.entries.length === 1 ? 'entry' : 'entries'}
                </span>
              </div>

              <div className="space-y-2">
                {group.entries.map((entry) => {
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
                            <span className="text-xs text-indigo-300">
                              ({entry.counterparty_vpa})
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-1 text-xs text-slate-400">
                          {!isSystem && entry.note ? `"${entry.note}" · ` : ''}
                          Balance after: {formatRupees(entry.balance_after_paise)} ·{' '}
                          {new Date(entry.created_at).toLocaleTimeString('en-IN', {
                            hour: '2-digit',
                            minute: '2-digit',
                            second: '2-digit',
                          })}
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
                })}
              </div>
            </section>
          ))}
        </div>
      )}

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
