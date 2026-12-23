import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownLeft, ArrowLeft, ArrowUpRight, RotateCcw } from 'lucide-react';
import { apiRequest, formatRupees } from '../api.js';

const STATUS_BADGE = {
  SUCCESS: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  PENDING: 'bg-amber-50 text-amber-800 border-amber-200',
  REVERSED: 'bg-sky-50 text-sky-800 border-sky-200',
  FAILED: 'bg-rose-50 text-rose-800 border-rose-200',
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
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
        <div className="min-w-0">
          <h2 className="text-lg font-bold text-[#002970]">Passbook & History</h2>
          <p className="truncate text-xs text-slate-600">
            Date-wise sorted ledger for {activeAccount?.vpa || 'your wallet'} · Click any row for
            Money Trail
          </p>
        </div>

        <Link
          to="/"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Home</span>
        </Link>
      </div>

      {allOwnedAccounts.length > 1 ? (
        <div className="flex flex-wrap gap-2">
          {allOwnedAccounts.map((acc) => (
            <button
              key={acc.id}
              type="button"
              onClick={() => onSelectAccount(acc.id)}
              className={`rounded-full px-3 py-1.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer ${
                (selectedAccountId || activeAccount?.id) === acc.id
                  ? 'bg-[#002970] text-white'
                  : 'border border-slate-300 bg-white text-slate-700 hover:border-[#00baf2]'
              }`}
            >
              {acc.vpa} ({acc.kind})
            </button>
          ))}
        </div>
      ) : null}

      {groupedByDate.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 shadow-sm">
          No transactions yet for this account.
        </div>
      ) : (
        <div className="space-y-4">
          {groupedByDate.map((group) => (
            <section
              key={group.dateKey}
              className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6"
            >
              <div className="mb-3 flex items-center justify-between border-b border-slate-100 pb-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#002970]">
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
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate font-semibold text-slate-900">{title}</span>
                            {!isSystem && entry.counterparty_vpa ? (
                              <span className="truncate text-xs text-[#002970]">
                                ({entry.counterparty_vpa})
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                            {entry.payment_status ? (
                              <span
                                className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold ${statusClass}`}
                              >
                                {entry.payment_status}
                              </span>
                            ) : null}
                            {!isSystem && entry.note ? (
                              <span className="truncate">"{entry.note}" ·</span>
                            ) : null}
                            <span>
                              {new Date(entry.created_at).toLocaleTimeString('en-IN', {
                                hour: '2-digit',
                                minute: '2-digit',
                                second: '2-digit',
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
                })}
              </div>
            </section>
          ))}
        </div>
      )}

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
