import { type FormEvent, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { isApiError } from "../api/client.ts";
import { homeFor, useAuth } from "../auth/AuthContext.tsx";
import { Button, ErrorNotice, TextField } from "../components/ui.tsx";
import { BRAND, LOGIN_POINTS, PRODUCT_COPY } from "../content/copy.ts";
import { HeroArt } from "../components/visual.tsx";
import { PRODUCT_ORDER, PRODUCTS } from "../domain/products.ts";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateLogin(email: string, password: string): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!EMAIL_RE.test(email.trim())) errors.email = "Enter a valid email address.";
  if (password.length < 1 || password.length > 128) errors.password = "Enter your password (1 to 128 characters).";
  return errors;
}

// Accounts are seeded by the gateway (context/03 section 1); there is no sign-up endpoint in this design.
const DEMO_ACCOUNTS = [
  { label: "Client — Alice", email: "alice@example.com", password: "Client@123" },
  { label: "Admin", email: "admin@insure.local", password: "Admin@123" },
];

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const errors = validateLogin(email, password);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setSubmitting(true);
    try {
      const user = await login(email.trim(), password);
      const home = homeFor(user.role);
      const from = (location.state as { from?: string } | null)?.from;
      // Only return to the page the guard bounced us from if it belongs to this user's workspace.
      navigate(from && (from === home || from.startsWith(`${home}/`)) ? from : home, { replace: true });
    } catch (err) {
      setError(err);
      setSubmitting(false);
    }
  }

  return (
    <div className="grid min-h-screen lg:grid-cols-2">
      <aside className="hero-gradient relative hidden flex-col justify-between overflow-hidden p-12 text-white lg:flex">
        <HeroArt className="pointer-events-none absolute -bottom-10 -right-16 h-[28rem] w-[32rem] opacity-40" />
        <div className="flex items-center gap-2">
          <span aria-hidden="true" className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/15 text-lg font-bold ring-1 ring-white/30">
            I
          </span>
          <span className="text-xl font-semibold tracking-tight">{BRAND.name}</span>
        </div>
        <div className="animate-slide-up">
          <p className="font-display text-5xl font-extrabold leading-tight tracking-tight">{BRAND.tagline}</p>
          <p className="mt-4 max-w-md text-teal-50">{BRAND.promise}</p>
          <ul className="mt-8 space-y-3">
            {LOGIN_POINTS.map((p) => (
              <li key={p} className="flex items-start gap-3 text-teal-50">
                <span aria-hidden="true" className="mt-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-white/20 text-xs">
                  ✓
                </span>
                {p}
              </li>
            ))}
          </ul>
        </div>
        <div className="grid grid-cols-3 gap-3 text-sm">
          {PRODUCT_ORDER.map((type) => (
            <div key={type} className="rounded-xl bg-white/10 p-3 ring-1 ring-inset ring-white/20 backdrop-blur-sm">
              <p className="font-semibold">{PRODUCTS[type].label.replace(" insurance", "")}</p>
              <p className="mt-1 text-xs text-teal-100">{PRODUCT_COPY[type].headline}</p>
            </div>
          ))}
        </div>
      </aside>

      <main className="flex items-center justify-center bg-slate-50 px-4 py-10">
        <div className="animate-slide-up w-full max-w-md">
          <div className="mb-6 text-center lg:text-left">
            <span aria-hidden="true" className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-gradient-to-br from-teal-600 to-teal-800 text-xl font-bold text-white shadow lg:hidden">
              I
            </span>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Sign in to Insure</h1>
            <p className="mt-1 text-sm text-slate-600">Clients and administrators sign in here.</p>
          </div>
          <form onSubmit={onSubmit} noValidate className="space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            {isApiError(error) && error.code === "INVALID_CREDENTIALS" ? (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
                {error.message}
              </div>
            ) : (
              <ErrorNotice error={error} />
            )}
            <TextField label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} error={fieldErrors.email} />
            <TextField label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} error={fieldErrors.password} />
            <Button type="submit" loading={submitting} className="w-full">
              Sign in
            </Button>
            <p className="text-center text-xs text-slate-500">Your details are encrypted. We never show them to anyone but you.</p>
          </form>
          {import.meta.env.DEV && (
            <div className="mt-4 rounded-lg border border-dashed border-slate-300 p-3 text-xs text-slate-600">
              <p className="mb-2 font-medium">Seeded demo accounts (development only)</p>
              <div className="flex flex-wrap gap-2">
                {DEMO_ACCOUNTS.map((a) => (
                  <Button
                    key={a.email}
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setEmail(a.email);
                      setPassword(a.password);
                    }}
                  >
                    {a.label}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
