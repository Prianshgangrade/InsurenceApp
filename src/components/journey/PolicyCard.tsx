// The "policy card" on the policy detail page: product, number, cover and a ring that shows the days left of the term.
import type { ReactNode } from "react";
import type { Policy } from "../../api/types.ts";
import { PRODUCTS } from "../../domain/products.ts";
import { formatDate, formatInr, todayUtc } from "../../lib/format.ts";
import { PRODUCT_ACCENT, ProductBadge, RingProgress } from "../visual.tsx";

export const TERM_DAYS = 365;

/** Whole days left of the term INCLUDING today and the end date (end = start + 364 days), never negative. */
export function daysLeft(endDate: string, today: string = todayUtc()): number {
  const day = 86_400_000;
  return Math.max(0, Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / day) + 1);
}

export function PolicyRing({ policy }: { policy: Pick<Policy, "status" | "end_date"> }) {
  if (policy.status === "ACTIVE" && policy.end_date) {
    const left = Math.min(TERM_DAYS, daysLeft(policy.end_date));
    return (
      <RingProgress
        value={left}
        max={TERM_DAYS}
        size={104}
        color={left <= 30 ? "#d97706" : "#0f766e"}
        center={left}
        caption={left === 1 ? "day left" : "days left"}
        label={`Cover: ${left} of ${TERM_DAYS} days left`}
      />
    );
  }
  if (policy.status === "PENDING_PAYMENT") {
    return <RingProgress value={0} max={TERM_DAYS} size={104} color="#d97706" center="—" caption="not started" label="Cover has not started: awaiting payment" />;
  }
  const label = policy.status === "CANCELLED" ? "Policy cancelled" : "Policy expired";
  return <RingProgress value={0} max={TERM_DAYS} size={104} color="#94a3b8" center="0" caption="days left" label={label} />;
}

export function PolicyCard({ policy, actions }: { policy: Policy; actions?: ReactNode }) {
  const meta = PRODUCTS[policy.product_type];
  const accent = PRODUCT_ACCENT[policy.product_type];
  const muted = policy.status === "CANCELLED" || policy.status === "EXPIRED";
  return (
    <section aria-label="Policy card" className={`animate-slide-up overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm ${muted ? "opacity-80" : ""}`}>
      <div className={`h-1.5 bg-gradient-to-r ${muted ? "from-slate-300 to-slate-400" : accent.gradient}`} />
      <div className="flex flex-wrap items-center gap-5 p-5 sm:p-6">
        <ProductBadge type={policy.product_type} size="lg" />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-slate-500">{meta.label}</p>
          <p className="font-display text-xl font-extrabold tracking-tight text-slate-900">{policy.policy_number}</p>
          <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs text-slate-500">Cover</dt>
              <dd className="font-semibold text-slate-900">{formatInr(policy.coverage_amount_inr)}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Premium</dt>
              <dd className="font-semibold text-slate-900">{formatInr(policy.annual_premium_inr)} / yr</dd>
            </div>
            <div className="col-span-2 sm:col-span-1">
              <dt className="text-xs text-slate-500">Cover period</dt>
              <dd className="font-semibold text-slate-900">
                {policy.start_date && policy.end_date ? `${formatDate(policy.start_date)} – ${formatDate(policy.end_date)}` : "Starts once paid"}
              </dd>
            </div>
          </dl>
        </div>
        <div className="flex flex-col items-center gap-1 text-center">
          <PolicyRing policy={policy} />
          {policy.status === "PENDING_PAYMENT" && <p className="text-xs font-medium text-amber-700">Awaiting payment</p>}
          {policy.status === "CANCELLED" && <p className="text-xs font-medium text-slate-500">This policy was cancelled</p>}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 bg-slate-50/60 px-5 py-3 sm:px-6">{actions}</div>}
    </section>
  );
}
