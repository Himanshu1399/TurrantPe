import { useEffect, useMemo, useRef, useState } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router-dom';
import { History, Home, LogOut } from 'lucide-react';
import { apiRequest, getSafeNextPath } from './api.js';
import LoginPage from './pages/LoginPage.jsx';
import SignupPage from './pages/SignupPage.jsx';
import ForgotPasswordPage from './pages/ForgotPasswordPage.jsx';
import DashboardPage from './pages/DashboardPage.jsx';
import HistoryPage from './pages/HistoryPage.jsx';
import CheckoutPage from './pages/CheckoutPage.jsx';

function RequireAuthRedirect() {
  const location = useLocation();
  const next = encodeURIComponent(`${location.pathname}${location.search}`);
  return <Navigate to={`/login?next=${next}`} replace />;
}

function AuthenticatedNextRedirect() {
  const [searchParams] = useSearchParams();
  const nextPath = getSafeNextPath(searchParams.get('next'));
  return <Navigate to={nextPath} replace />;
}

function MobileBottomNav() {
  const { pathname } = useLocation();
  const isHome = pathname === '/';
  const isHistory = pathname === '/history';

  return (
    <nav
      aria-label="Mobile navigation"
      className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-slate-200 bg-white/95 backdrop-blur"
    >
      <div className="mx-auto grid max-w-3xl grid-cols-2">
        <Link
          to="/"
          className={`flex flex-col items-center justify-center gap-1 py-2.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#00baf2] ${
            isHome ? 'text-[#002970] border-t-2 border-[#00baf2]' : 'text-slate-500'
          }`}
        >
          <Home className="h-5 w-5" />
          <span>Home</span>
        </Link>
        <Link
          to="/history"
          className={`flex flex-col items-center justify-center gap-1 py-2.5 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#00baf2] ${
            isHistory ? 'text-[#002970] border-t-2 border-[#00baf2]' : 'text-slate-500'
          }`}
        >
          <History className="h-5 w-5" />
          <span>History</span>
        </Link>
      </div>
    </nav>
  );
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

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        syncAll();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    // Fallback poll so balances & history stay live even if SSE is interrupted
    const pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncAll();
      }
    }, 1500);

    return () => {
      es.close();
      clearInterval(pollTimer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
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
      <div className="min-h-screen bg-slate-50 text-slate-900 overflow-x-hidden">
        <header className="sticky top-0 z-30 border-b border-[#001d52] bg-[#002970] text-white shadow-sm">
          <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
            <Link
              to="/"
              className="flex min-w-0 items-center gap-2.5 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2]"
            >
              <img
                src="/logo.svg"
                alt="TurrantPe"
                className="h-9 w-9 shrink-0 rounded-xl bg-white p-1 shadow-sm"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-lg font-bold tracking-tight text-white">
                    Turrant<span className="text-[#00baf2]">Pe</span>
                  </h1>
                  <span className="hidden xs:inline-block rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-100">
                    Simulator
                  </span>
                </div>
                <p className="truncate text-[11px] text-sky-200">
                  UPI Learning Simulator · No real money
                </p>
              </div>
            </Link>

            <div className="flex shrink-0 items-center gap-2">
              {user ? (
                <div className="hidden sm:flex items-center gap-2">
                  <Link
                    to="/"
                    className="rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2]"
                  >
                    Home
                  </Link>
                  <Link
                    to="/history"
                    className="rounded-lg bg-[#00baf2] px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    History
                  </Link>
                </div>
              ) : null}

              <span
                className={`hidden sm:inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                  health.loading
                    ? 'bg-white/10 text-sky-100'
                    : health.ok
                      ? 'bg-emerald-500/20 text-emerald-100'
                      : 'bg-rose-500/20 text-rose-100'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    health.loading ? 'bg-sky-200' : health.ok ? 'bg-emerald-400' : 'bg-rose-400'
                  }`}
                />
                {health.loading ? 'Checking' : health.ok ? 'Online' : 'Offline'}
              </span>

              {user ? (
                <button
                  type="button"
                  onClick={handleLogout}
                  aria-label="Log out"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/25 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Log Out</span>
                </button>
              ) : null}
            </div>
          </div>
        </header>

        <main className={`mx-auto max-w-3xl px-4 py-6 sm:px-6 ${user ? 'pb-24 sm:pb-8' : 'pb-8'}`}>
          {banner ? (
            <div
              role="status"
              className={`mb-6 flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-sm shadow-xs ${
                banner.type === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-rose-200 bg-rose-50 text-rose-900'
              }`}
            >
              <span className="min-w-0 break-words">{banner.text}</span>
              <button
                type="button"
                onClick={() => setBanner(null)}
                className="shrink-0 rounded-md px-2 py-1 text-xs font-semibold opacity-80 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          ) : null}

          {sessionLoading ? (
            <div className="py-20 text-center text-sm text-slate-600">Loading your wallet...</div>
          ) : (
            <Routes>
              <Route
                path="/login"
                element={
                  user ? (
                    <AuthenticatedNextRedirect />
                  ) : (
                    <LoginPage onAuthSuccess={loadSession} onNotify={notify} />
                  )
                }
              />
              <Route
                path="/signup"
                element={
                  user ? (
                    <AuthenticatedNextRedirect />
                  ) : (
                    <SignupPage onAuthSuccess={loadSession} onNotify={notify} />
                  )
                }
              />
              <Route
                path="/forgot-password"
                element={
                  user ? (
                    <AuthenticatedNextRedirect />
                  ) : (
                    <ForgotPasswordPage onNotify={notify} />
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
                      ledgerEntries={ledgerEntries}
                      liveTick={liveTick}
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

        {user ? <MobileBottomNav /> : null}
      </div>
    </BrowserRouter>
  );
}
