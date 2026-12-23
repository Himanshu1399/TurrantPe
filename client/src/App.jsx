import { useEffect, useMemo, useRef, useState } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { apiRequest } from './api.js';
import LoginPage from './pages/LoginPage.jsx';
import SignupPage from './pages/SignupPage.jsx';
import DashboardPage from './pages/DashboardPage.jsx';
import HistoryPage from './pages/HistoryPage.jsx';
import CheckoutPage from './pages/CheckoutPage.jsx';

function RequireAuthRedirect() {
  const location = useLocation();
  const next = encodeURIComponent(`${location.pathname}${location.search}`);
  return <Navigate to={`/login?next=${next}`} replace />;
}

export default function App() {
  const [health, setHealth] = useState({ loading: true, ok: false, database: 'checking' });
  const [sessionLoading, setSessionLoading] = useState(true);
  const [user, setUser] = useState(null);
  const [userAccounts, setUserAccounts] = useState([]);
  const [merchants, setMerchants] = useState([]);
  const [directory, setDirectory] = useState([]);
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [ledgerEntries, setLedgerEntries] = useState([]);
  const [liveTick, setLiveTick] = useState(0);
  const [banner, setBanner] = useState(null);
  const activeAccountIdRef = useRef('');

  const allOwnedAccounts = useMemo(() => {
    const personal = userAccounts.map((a) => ({
      ...a,
      displayName: user?.full_name || 'Personal',
      kind: 'USER',
    }));
    const merchantAccs = merchants
      .filter((m) => m.account_id)
      .map((m) => ({
        id: m.account_id,
        vpa: m.vpa,
        balance_paise: m.balance_paise,
        status: m.status,
        displayName: m.business_name,
        kind: 'MERCHANT',
      }));
    return [...personal, ...merchantAccs];
  }, [userAccounts, merchants, user]);

  const activeAccount = useMemo(
    () => allOwnedAccounts.find((a) => a.id === selectedAccountId) || allOwnedAccounts[0] || null,
    [allOwnedAccounts, selectedAccountId]
  );

  useEffect(() => {
    activeAccountIdRef.current = activeAccount?.id || '';
  }, [activeAccount?.id]);

  function notify(type, text) {
    setBanner({ type, text });
  }

  async function checkHealth() {
    setHealth((prev) => ({ ...prev, loading: true }));
    try {
      const res = await fetch('/health');
      const data = await res.json();
      setHealth({
        loading: false,
        ok: res.ok && data.status === 'ok',
        database: data.database || 'unknown',
      });
    } catch {
      setHealth({ loading: false, ok: false, database: 'unreachable' });
    }
  }

  async function loadSession() {
    try {
      const [meData, dirData] = await Promise.all([
        apiRequest('/api/auth/me'),
        apiRequest('/api/accounts/directory'),
      ]);
      setUser(meData.user);
      setUserAccounts(meData.accounts || []);
      setMerchants(meData.merchants || []);
      setDirectory(dirData.directory || []);
    } catch {
      setUser(null);
      setUserAccounts([]);
      setMerchants([]);
      setDirectory([]);
    } finally {
      setSessionLoading(false);
    }
  }

  async function loadLedger(accountId) {
    if (!accountId) {
      setLedgerEntries([]);
      return;
    }
    try {
      const { entries } = await apiRequest(`/api/ledger?accountId=${accountId}`);
      setLedgerEntries(entries || []);
    } catch {
      setLedgerEntries([]);
    }
  }

  useEffect(() => {
    checkHealth();
    loadSession();
  }, []);

  useEffect(() => {
    if (!user?.id) return;
    const es = new EventSource('/api/events', { withCredentials: true });
    const syncAll = () => {
      loadSession();
      if (activeAccountIdRef.current) {
        loadLedger(activeAccountIdRef.current);
      }
      setLiveTick((t) => t + 1);
    };
    es.addEventListener('connected', syncAll);
    es.addEventListener('wallet_updated', syncAll);
    return () => {
      es.close();
    };
  }, [user?.id]);

  useEffect(() => {
    if (activeAccount?.id) {
      loadLedger(activeAccount.id);
    }
  }, [activeAccount?.id]);

  async function handleLogout() {
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setUser(null);
    setUserAccounts([]);
    setMerchants([]);
    setSelectedAccountId('');
    setLedgerEntries([]);
    setBanner(null);
  }

  return (
    <BrowserRouter>
      <div className="min-h-screen bg-slate-950 text-slate-100">
        <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-6 py-4">
            <Link to="/" className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 font-bold text-white">
                T₹
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-lg font-bold text-white">TurrantPe</h1>
                  <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
                    Simulator
                  </span>
                </div>
                <p className="text-xs text-slate-400">
                  Learning-only UPI simulator · No real money or banks
                </p>
              </div>
            </Link>

            <div className="flex items-center gap-3">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${
                  health.loading
                    ? 'bg-slate-800 text-slate-300'
                    : health.ok
                      ? 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                      : 'border border-rose-500/30 bg-rose-500/15 text-rose-300'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    health.loading
                      ? 'bg-slate-400'
                      : health.ok
                        ? 'bg-emerald-400'
                        : 'bg-rose-400'
                  }`}
                />
                {health.loading ? 'Checking' : health.ok ? 'DB Online' : 'DB Offline'}
              </span>

              {user ? (
                <div className="flex items-center gap-3">
                  <Link
                    to="/"
                    className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                  >
                    Dashboard
                  </Link>
                  <Link
                    to="/history"
                    className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                  >
                    History
                  </Link>
                  <span className="text-sm text-slate-300">{user.full_name}</span>
                  <button
                    type="button"
                    onClick={handleLogout}
                    className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 cursor-pointer"
                  >
                    Log Out
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-5xl px-6 py-8">
          {banner ? (
            <div
              className={`mb-6 flex items-center justify-between rounded-xl border px-4 py-3 text-sm ${
                banner.type === 'success'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-200'
              }`}
            >
              <span>{banner.text}</span>
              <button
                type="button"
                onClick={() => setBanner(null)}
                className="text-xs opacity-75 hover:opacity-100 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          ) : null}

          {sessionLoading ? (
            <div className="py-20 text-center text-sm text-slate-400">Loading your wallet...</div>
          ) : (
            <Routes>
              <Route
                path="/login"
                element={
                  user ? (
                    <Navigate to="/" replace />
                  ) : (
                    <LoginPage onAuthSuccess={loadSession} onNotify={notify} />
                  )
                }
              />
              <Route
                path="/signup"
                element={
                  user ? (
                    <Navigate to="/" replace />
                  ) : (
                    <SignupPage onAuthSuccess={loadSession} onNotify={notify} />
                  )
                }
              />
              <Route
                path="/"
                element={
                  user ? (
                    <DashboardPage
                      allOwnedAccounts={allOwnedAccounts}
                      activeAccount={activeAccount}
                      selectedAccountId={selectedAccountId}
                      onSelectAccount={setSelectedAccountId}
                      directory={directory}
                      merchants={merchants}
                      onRefreshSession={loadSession}
                      onNotify={notify}
                    />
                  ) : (
                    <Navigate to="/login" replace />
                  )
                }
              />
              <Route
                path="/history"
                element={
                  user ? (
                    <HistoryPage
                      allOwnedAccounts={allOwnedAccounts}
                      activeAccount={activeAccount}
                      selectedAccountId={selectedAccountId}
                      onSelectAccount={setSelectedAccountId}
                      ledgerEntries={ledgerEntries}
                      liveTick={liveTick}
                      onNotify={notify}
                    />
                  ) : (
                    <Navigate to="/login" replace />
                  )
                }
              />
              <Route
                path="/checkout/:requestId"
                element={
                  user ? (
                    <CheckoutPage
                      allOwnedAccounts={allOwnedAccounts}
                      onRefreshSession={loadSession}
                      onNotify={notify}
                    />
                  ) : (
                    <RequireAuthRedirect />
                  )
                }
              />
              <Route path="*" element={<Navigate to={user ? '/' : '/login'} replace />} />
            </Routes>
          )}
        </main>
      </div>
    </BrowserRouter>
  );
}
