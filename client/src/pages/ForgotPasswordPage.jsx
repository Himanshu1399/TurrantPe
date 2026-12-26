import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { apiRequest, getSafeNextPath } from '../api.js';

const INPUT_CLASS =
  'w-full rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] focus-visible:border-[#00baf2]';

export default function ForgotPasswordPage({ onNotify }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const nextPath = getSafeNextPath(searchParams.get('next'));
  const loginUrl = nextPath !== '/' ? `/login?next=${encodeURIComponent(nextPath)}` : '/login';

  const [form, setForm] = useState({
    phone: '',
    pin: '',
    newPassword: '',
    confirmPassword: '',
  });
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setSuccess('');

    if (form.newPassword.length < 6) {
      setError('New password must be at least 6 characters');
      return;
    }
    if (form.newPassword !== form.confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setSubmitting(true);
    try {
      const data = await apiRequest('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({
          phone: form.phone,
          pin: form.pin,
          newPassword: form.newPassword,
        }),
      });
      const msg = data.message || 'Password updated. You can now log in.';
      setSuccess(msg);
      if (onNotify) onNotify('success', msg);
      setTimeout(() => {
        navigate(loginUrl);
      }, 1200);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-7">
      <h2 className="text-xl font-bold text-[#002970]">Reset Password</h2>
      <p className="mt-1 text-xs text-slate-600">
        Verify your phone number and 4-digit UPI PIN to set a new password.
      </p>

      <form onSubmit={handleSubmit} className="mt-6 space-y-4">
        <div>
          <label htmlFor="fp-phone" className="mb-1.5 block text-xs font-semibold text-slate-700">
            Phone Number
          </label>
          <input
            id="fp-phone"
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
          <label htmlFor="fp-pin" className="mb-1.5 block text-xs font-semibold text-slate-700">
            4-Digit UPI PIN
          </label>
          <input
            id="fp-pin"
            required
            type="password"
            inputMode="numeric"
            maxLength={4}
            placeholder="••••"
            value={form.pin}
            onChange={(e) => {
              setError('');
              setForm({ ...form, pin: e.target.value.replace(/\D/g, '').slice(0, 4) });
            }}
            className={`${INPUT_CLASS} tracking-widest`}
          />
        </div>

        <div>
          <label htmlFor="fp-password" className="mb-1.5 block text-xs font-semibold text-slate-700">
            New Password
          </label>
          <input
            id="fp-password"
            required
            type="password"
            minLength={6}
            placeholder="At least 6 characters"
            value={form.newPassword}
            onChange={(e) => {
              setError('');
              setForm({ ...form, newPassword: e.target.value });
            }}
            className={INPUT_CLASS}
          />
        </div>

        <div>
          <label htmlFor="fp-confirm" className="mb-1.5 block text-xs font-semibold text-slate-700">
            Confirm New Password
          </label>
          <input
            id="fp-confirm"
            required
            type="password"
            minLength={6}
            placeholder="Re-enter new password"
            value={form.confirmPassword}
            onChange={(e) => {
              setError('');
              setForm({ ...form, confirmPassword: e.target.value });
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

        {success ? (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-800"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
            <span>{success}</span>
          </div>
        ) : null}

        <button
          type="submit"
          disabled={
            submitting ||
            !form.phone ||
            form.pin.length !== 4 ||
            !form.newPassword ||
            !form.confirmPassword
          }
          className="w-full rounded-xl bg-[#002970] py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
        >
          {submitting ? 'Updating Password...' : 'Reset Password'}
        </button>
      </form>

      <p className="mt-5 text-center text-xs text-slate-600">
        Remembered your password?{' '}
        <Link
          to={loginUrl}
          className="font-semibold text-[#002970] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] rounded"
        >
          Back to Log In
        </Link>
      </p>
    </div>
  );
}
