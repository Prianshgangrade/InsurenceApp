import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import { useUser } from "../../auth/AuthContext.tsx";
import { HeroAsk } from "../../components/AskBar.tsx";
import { Async, Card, EmptyState, StatCard } from "../../components/ui.tsx";
import { BRAND, DID_YOU_KNOW, PRODUCT_COPY, VALUE_PROPS } from "../../content/copy.ts";
import { isTerminal } from "../../domain/claimRules.ts";
import { HeroArt, ProductIcon } from "../../components/visual.tsx";
import { PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import { formatDate, formatDateTime, formatInr } from "../../lib/format.ts";

function Icon({ path }: { path: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} />
    </svg>
  );
}

const ICONS = {
  quote: "M9 7h6M9 11h6M9 15h4M6 3h12a1 1 0 0 1 1 1v16l-3-2-3 2-3-2-3 2V4a1 1 0 0 1 1-1z",
  plans: "M4 6h16M4 12h16M4 18h10",
  claim: "M12 3 4 6v6c0 5 3.4 8.4 8 9 4.6-.6 8-4 8-9V6l-8-3zM9 12l2 2 4-4",
  profile: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
  shield: "M12 3 4 6v6c0 5 3.4 8.4 8 9 4.6-.6 8-4 8-9V6l-8-3z",
};

function QuickAction({ to, label, text, icon }: { to: string; label: string; text: string; icon: string }) {
  return (
    <Link
      to={to}
      aria-label={label}
      className="group flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition hover:-translate-y-0.5 hover:border-teal-300 hover:shadow-md"
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-teal-50 text-teal-700 transition group-hover:bg-teal-700 group-hover:text-white">
        <Icon path={icon} />
      </span>
      <span>
        <span className="block font-medium text-slate-900">{label}</span>
        <span className="block text-sm text-slate-600">{text}</span>
      </span>
    </Link>
  );
}

function StatLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link to={to} className="block rounded-xl transition hover:-translate-y-0.5 hover:shadow-md">
      {children}
    </Link>
  );
}

export function ClientDashboard() {
  const user = useUser();
  const policies = useQuery({ queryKey: ["policies", "dashboard"], queryFn: () => api.policies.list({ page_size: 100 }) });
  const invoices = useQuery({
    queryKey: ["invoices", "dashboard"],
    queryFn: () => api.billing.invoices({ status: "OPEN", page_size: 100 }),
  });
  const claims = useQuery({ queryKey: ["claims", "dashboard"], queryFn: () => api.claims.list({ page_size: 100 }) });
  const notifications = useQuery({
    queryKey: ["notifications", "recent"],
    queryFn: () => api.notifications.list({ page_size: 5 }),
  });

  const activePolicies = policies.data?.items.filter((p) => p.status === "ACTIVE").length;
  const openClaims = claims.data?.items.filter((c) => !isTerminal(c.status)).length;
  const dueTotal = invoices.data?.items.reduce((sum, i) => sum + i.amount_inr, 0);
  const tip = DID_YOU_KNOW[new Date().getDate() % DID_YOU_KNOW.length];

  return (
    <div className="space-y-8">
      <section className="hero-gradient animate-slide-up relative overflow-hidden rounded-3xl p-6 text-white shadow-xl sm:p-10">
        <HeroArt className="pointer-events-none absolute -right-10 -top-6 hidden h-[26rem] w-[30rem] opacity-90 xl:block" />
        <p className="relative text-sm font-medium text-teal-100">{BRAND.tagline}</p>
        <h1 className="font-display relative mt-1 text-3xl font-extrabold tracking-tight sm:text-5xl">Welcome, {user.full_name.split(" ")[0] ?? user.full_name}</h1>
        <p className="relative mt-3 max-w-xl text-lg text-teal-50">{BRAND.promise}</p>
        <div className="relative mt-8 max-w-2xl">
          <HeroAsk />
        </div>
      </section>

      <section aria-label="Quick actions" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <QuickAction to="/client/quotes/new" label="Get a quote" text="Price your cover in a couple of minutes." icon={ICONS.quote} />
        <QuickAction to="/client/plans?tab=find" label="Find my best plan" text="Tell us what you need; we'll rank the plans." icon={ICONS.plans} />
        <QuickAction to="/client/claims/new" label="File a claim" text="Something happened? Start a claim and track it." icon={ICONS.claim} />
        <QuickAction to="/client/profile" label="My details" text="Keep your details up to date, safely." icon={ICONS.profile} />
      </section>

      <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatLink to="/client/policies">
          <StatCard
            label="Policies"
            value={policies.data ? policies.data.total : "—"}
            hint={activePolicies !== undefined ? `${activePolicies} active` : undefined}
          />
        </StatLink>
        <StatLink to="/client/billing">
          <StatCard
            label="Open invoices"
            value={invoices.data ? invoices.data.total : "—"}
            hint={dueTotal !== undefined ? `${formatInr(dueTotal)} due` : undefined}
          />
        </StatLink>
        <StatLink to="/client/claims">
          <StatCard
            label="Claims"
            value={claims.data ? claims.data.total : "—"}
            hint={openClaims !== undefined ? `${openClaims} in progress` : undefined}
          />
        </StatLink>
        <StatLink to="/client/notifications">
          <StatCard label="Unread notifications" value={notifications.data ? notifications.data.unread_count : "—"} />
        </StatLink>
      </dl>

      <section aria-labelledby="protect-h">
        <h2 id="protect-h" className="font-display text-2xl font-extrabold tracking-tight text-slate-900">
          Protect what matters most
        </h2>
        <p className="mb-4 text-sm text-slate-600">Three ways to look after your drive, your family and your home.</p>
        <div className="grid gap-4 md:grid-cols-3">
          {PRODUCT_ORDER.map((type) => {
            const copy = PRODUCT_COPY[type];
            return (
              <article key={type} aria-label={PRODUCTS[type].label} className="group overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm transition hover:-translate-y-0.5 hover:shadow-md">
                <div className={`flex items-center gap-3 bg-gradient-to-r ${copy.accent} px-5 py-4 text-sm font-semibold text-white`}>
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/20 ring-1 ring-inset ring-white/30">
                    <ProductIcon type={type} className="h-5 w-5 text-white" />
                  </span>
                  {PRODUCTS[type].label}
                </div>
                <div className="p-5">
                  <h3 className="text-lg font-semibold text-slate-900">{copy.headline}</h3>
                  <p className="mt-1 text-sm text-slate-600">{copy.blurb}</p>
                  <ul className="mt-3 space-y-1 text-sm text-slate-700">
                    {copy.points.map((p) => (
                      <li key={p} className="flex gap-2">
                        <span aria-hidden="true" className="text-teal-700">
                          ✓
                        </span>
                        {p}
                      </li>
                    ))}
                  </ul>
                  <Link to={`/client/plans?product=${type}`} className="mt-4 inline-flex items-center gap-1 text-sm font-medium text-teal-700 hover:underline">
                    {copy.cta} <span aria-hidden="true">→</span>
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Recent notifications" actions={<Link to="/client/notifications" className="text-sm text-teal-700 hover:underline">View all</Link>}>
          <Async query={notifications}>
            {(page) =>
              page.items.length === 0 ? (
                <EmptyState title="No notifications yet">Updates on your policies and claims will show up here.</EmptyState>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {page.items.map((n) => (
                    <li key={n.id} className="py-2.5">
                      <p className={`text-sm ${n.read ? "text-slate-700" : "font-semibold text-slate-900"}`}>{n.title}</p>
                      <p className="text-sm text-slate-600">{n.message}</p>
                      <p className="mt-0.5 text-xs text-slate-500">{formatDateTime(n.created_at)}</p>
                    </li>
                  ))}
                </ul>
              )
            }
          </Async>
        </Card>
        <Card title="Needs your attention">
          <Async query={invoices}>
            {(page) =>
              page.items.length === 0 ? (
                <EmptyState title="Nothing to pay">You have no open invoices.</EmptyState>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {page.items.slice(0, 5).map((i) => (
                    <li key={i.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                      <span>
                        <span className="font-medium">{i.invoice_number}</span>
                        <span className="block text-xs text-slate-500">due {formatDate(i.due_date)}</span>
                      </span>
                      <span className="flex items-center gap-3">
                        <span className="font-medium">{formatInr(i.amount_inr)}</span>
                        <Link to="/client/billing" className="text-teal-700 hover:underline">
                          Pay
                        </Link>
                      </span>
                    </li>
                  ))}
                </ul>
              )
            }
          </Async>
        </Card>
      </div>

      <section aria-labelledby="why-h" className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 id="why-h" className="text-lg font-semibold text-slate-900">
          Why people choose {BRAND.name}
        </h2>
        <ul className="mt-4 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {VALUE_PROPS.map((v) => (
            <li key={v.title} className="flex gap-3">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-teal-50 text-teal-700">
                <Icon path={ICONS.shield} />
              </span>
              <span>
                <span className="block text-sm font-semibold text-slate-900">{v.title}</span>
                <span className="block text-sm text-slate-600">{v.text}</span>
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-5 rounded-lg bg-slate-50 px-4 py-3 text-sm text-slate-700">
          <span className="font-semibold text-slate-900">Did you know?</span> {tip}
        </p>
      </section>
    </div>
  );
}
