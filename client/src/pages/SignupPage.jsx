import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { apiRequest, getSafeNextPath } from '../api.js';

const INPUT_CLASS =
  'w-full rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] focus-visible:border-[#00baf2]';

export default function SignupPage({ onAuthSuccess }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const nextPath = getSafeNextPath(searchParams.get('next'));
  const loginUrl = nextPath !== '/' ? `/login?next=${encodeURIComponent(nextPath)}` : '/login';
  const [form, setForm] = useState({
    fullName: '',
    phone: '',
    password: '',
    pin: '',
    vpa: '',
  });
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await apiRequest('/api/auth/signup', {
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
      <h2 className="text-xl font-bold text-[#002970]">Create Your TurrantPe Account</h2>
      <p className="mt-1 text-xs text-slate-600">
        Your password and 4-digit UPI PIN are hashed with bcrypt.
      </p>

      <form onSubmit={handleSubmit} className="mt-6 space-y-4">
        <div>
          <label htmlFor="signup-name" className="mb-1.5 block text-xs font-semibold text-slate-700">
            Full Name
          </label>
          <input
            id="signup-name"
            required
            placeholder="e.g. Priya Sharma"
            value={form.fullName}
            onChange={(e) => {
              setError('');
              setForm({ ...form, fullName: e.target.value });
            }}
            className={INPUT_CLASS}
          />
        </div>

        <div>
          <label
            htmlFor="signup-phone"
            className="mb-1.5 block text-xs font-semibold text-slate-700"
          >
            Phone Number
          </label>
          <input
            id="signup-phone"
            required
            inputMode="tel"
            placeholder="10-15 digits"
            value={form.phone}
            onChange={(e) => {
              setError('');
              setForm({ ...form, phone: e.target.value });
            }}
            className={INPUT_CLASS}
          />
        </div>

        <div>
          <label
            htmlFor="signup-password"
            className="mb-1.5 block text-xs font-semibold text-slate-700"
          >
            Password
          </label>
          <input
            id="signup-password"
            required
            type="password"
            minLength={6}
            placeholder="Minimum 6 characters"
            value={form.password}
            onChange={(e) => {
              setError('');
              setForm({ ...form, password: e.target.value });
            }}
            className={INPUT_CLASS}
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="signup-pin"
              className="mb-1.5 block text-xs font-semibold text-slate-700"
            >
              4-digit UPI PIN
            </label>
            <input
              id="signup-pin"
              required
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              pattern="\d{4}"
              placeholder="••••"
              value={form.pin}
              onChange={(e) => {
                setError('');
                setForm({ ...form, pin: e.target.value.replace(/\D/g, '').slice(0, 4) });
              }}
              className={INPUT_CLASS}
            />
          </div>

          <div>
            <label
              htmlFor="signup-vpa"
              className="mb-1.5 block text-xs font-semibold text-slate-700"
            >
              UPI ID
            </label>
            <input
              id="signup-vpa"
              required
              placeholder="name@turrantpe"
              value={form.vpa}
              onChange={(e) => {
                setError('');
                setForm({ ...form, vpa: e.target.value });
              }}
              className={INPUT_CLASS}
            />
          </div>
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
          disabled={submitting}
          className="w-full rounded-xl bg-[#002970] py-2.5 text-sm font-semibold text-white hover:bg-[#001d52] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] cursor-pointer"
        >
          {submitting ? 'Creating account...' : 'Sign Up'}
        </button>
      </form>

      <p className="mt-5 text-center text-xs text-slate-600">
        Already have an account?{' '}
        <Link
          to={loginUrl}
          className="font-semibold text-[#002970] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00baf2] rounded"
        >
          Log In
        </Link>
      </p>
    </div>
  );
}
