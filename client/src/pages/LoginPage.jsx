import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { apiRequest, getSafeNextPath } from '../api.js';

const INPUT_CLASS =
  'w-full rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] focus-visible:border-[#00baf2]';

export default function LoginPage({ onAuthSuccess }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const nextPath = getSafeNextPath(searchParams.get('next'));
  const signupUrl = nextPath !== '/' ? `/signup?next=${encodeURIComponent(nextPath)}` : '/signup';
  const forgotPasswordUrl =
    nextPath !== '/' ? `/forgot-password?next=${encodeURIComponent(nextPath)}` : '/forgot-password';
  const [form, setForm] = useState({ phone: '', password: '' });
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await apiRequest('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(form),
      });
      await onAuthSuccess();
      navigate(nextPath);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-7">
      <h2 className="text-xl font-bold text-[#002970]">Log In to TurrantPe</h2>
      <p className="mt-1 text-xs text-slate-600">
        Sign in with your registered phone number and password.
      </p>

      <form onSubmit={handleSubmit} className="mt-6 space-y-4">
        <div>
          <label htmlFor="login-phone" className="mb-1.5 block text-xs font-semibold text-slate-700">
            Phone Number
          </label>
          <input
            id="login-phone"
            required
            inputMode="tel"
            placeholder="e.g. 9876543210"
            value={form.phone}
            onChange={(e) => {
              setError('');
              setForm({ ...form, phone: e.target.value });
            }}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label htmlFor="login-password" className="block text-xs font-semibold text-slate-700">
              Password
            </label>
            <Link
              to={forgotPasswordUrl}
              className="text-xs font-semibold text-[#002970] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] rounded"
            >
              Forgot password?
            </Link>
          </div>
          <input
            id="login-password"
            required
            type="password"
            placeholder="Enter your password"
            value={form.password}
            onChange={(e) => {
              setError('');
              setForm({ ...form, password: e.target.value });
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
          disabled={submitting || !form.phone || !form.password}
          className="w-full rounded-xl bg-[#002970] py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
        >
          {submitting ? 'Logging in...' : 'Log In'}
        </button>
      </form>

      <p className="mt-5 text-center text-xs text-slate-600">
        New to TurrantPe?{' '}
        <Link
          to={signupUrl}
          className="font-semibold text-[#002970] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] rounded"
        >
          Create an account
        </Link>
      </p>
    </div>
  );
}
