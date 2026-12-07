import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { ClaimStatus, PolicyStatus } from "../../api/types.ts";
import { BarList, ChartCard, type Datum, SegmentedBar } from "../../components/charts.tsx";
import { Async, Card, PageHeader, StatCard, StatusBadge } from "../../components/ui.tsx";
import { PRODUCT_ACCENT, ProductIcon } from "../../components/visual.tsx";
import { PRODUCT_ORDER } from "../../domain/products.ts";
import { formatDateTime, formatInr, humanize } from "../../lib/format.ts";

// Colours (palette + validator verdicts are documented in components/charts.tsx):
//   claim pipeline = ordinal blue ramp (stage order = lightness order), money = one blue, products = validated accents,
//   status colours are the reserved status set and always come with a glyph + label + percentage + table view.
const CLAIM_STAGES: { key: ClaimStatus; color: string; glyph?: string; ink?: string }[] = [
  { key: "SUBMITTED", color: "#84b9f3", ink: "text-slate-900" },
  { key: "UNDER_REVIEW", color: "#338ced" },
  { key: "APPROVED", color: "#1b64be" },
  { key: "PAID", color: "#0e3d7e" },
  { key: "REJECTED", color: "#dc3c3d", glyph: "✕" },
];
const POLICY_STATUSES: { key: PolicyStatus; color: string; glyph: string; ink?: string }[] = [
  { key: "ACTIVE", color: "#0aac23", glyph: "✓" },
  { key: "PENDING_PAYMENT", color: "#fbb315", glyph: "…", ink: "text-slate-900" },
  { key: "EXPIRED", color: "#8c8c8c", glyph: "–" },
  { key: "CANCELLED", color: "#dc3c3d", glyph: "✕" },
];
const MONEY_BLUE = "#257de0";
const PRODUCT_NAME = { AUTO: "Auto", HEALTH: "Health", HOME: "Home" } as const;

function Glyph({ path }: { path: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} />
    </svg>
  );
}
const ICON = {
  shield: "M12 3 4 6v6c0 5 3.4 8.4 8 9 4.6-.6 8-4 8-9V6l-8-3zM9 12l2 2 4-4",
  rupee: "M7 5h10M7 9h10M7 5c5 0 7 2 7 4s-2 4-7 4l7 6",
  doc: "M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2",
  check: "M5 12l4 4 10-10",
  trend: "M4 17l5-5 4 4 7-8M15 8h5v5",
  inbox: "M4 13l2-8h12l2 8v6H4zM4 13h5l1 2h4l1-2h5",
};

function SectionTitle({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h2 id={id} className="font-display mb-3 text-sm font-bold uppercase tracking-[0.12em] text-slate-500">
      {children}
    </h2>
  );
}

function NetPositionHint({ value }: { value: number }) {
  if (value < 0) return <span className="font-medium text-red-700">▼ Paid out more than collected</span>;
  if (value > 0) return <span className="font-medium text-emerald-800">▲ Collected more than paid out</span>;
  return <span>Break-even: collected equals paid out</span>;
}

export function AdminDashboard() {
  const policyStats = useQuery({ queryKey: ["stats", "policies"], queryFn: api.policies.stats });
  const claimStats = useQuery({ queryKey: ["stats", "claims"], queryFn: api.claims.stats });
  const summary = useQuery({ queryKey: ["summary"], queryFn: api.billing.summary });
  const health = useQuery({ queryKey: ["system-health"], queryFn: api.system.health, refetchInterval: 15_000 });

  return (
    <>
      <PageHeader eyebrow="Operations" title="Admin dashboard" subtitle="Portfolio, claims workload, finances and system status." />

      <section aria-labelledby="sys-h" className="mb-8">
        <SectionTitle id="sys-h">System health</SectionTitle>
        <Card>
          <Async query={health} label="Checking services…">
            {(h) => {
              const upCount = h.services.filter((s) => s.status === "UP").length;
              const slowest = Math.max(1, ...h.services.map((s) => s.latency_ms));
              return (
                <>
                  <p className="mb-4 flex flex-wrap items-center gap-2 text-sm text-slate-700">
                    Overall: <StatusBadge value={h.status} />
                    <span className="text-xs text-slate-500">
                      {upCount} of {h.services.length} services responding · checked {formatDateTime(h.checked_at)}
                    </span>
                  </p>
                  <ul className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    {h.services.map((s) => {
                      const down = s.status !== "UP";
                      return (
                        <li
                          key={s.name}
                          data-testid={`svc-${s.name}`}
                          className={`rounded-xl border p-3 transition hover:-translate-y-0.5 hover:shadow-sm ${down ? "border-red-200 bg-red-50/60" : "border-slate-200 bg-white"}`}
                        >
                          <p className="flex items-center justify-between gap-2 text-sm font-medium capitalize text-slate-900">
                            <span className="flex items-center gap-1.5">
                              <span className={down ? "text-red-600" : "text-emerald-600"}>
                                <Glyph path={down ? "M6 6l12 12M18 6 6 18" : ICON.check} />
                              </span>
                              {s.name}
                            </span>
                            <StatusBadge value={s.status} />
                          </p>
                          <p className="mt-1 text-xs text-slate-500">
                            :{s.port} · {s.latency_ms} ms
                          </p>
                          {/* latency on one shared scale across the six services (decorative; the number is in the text above) */}
                          <span aria-hidden="true" title={`${s.latency_ms} ms`} className="mt-2 block h-1 rounded-full bg-slate-100">
                            <span className="block h-1 rounded-full bg-slate-400" style={{ width: `${Math.max(4, (s.latency_ms / slowest) * 100)}%` }} />
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </>
              );
            }}
          </Async>
        </Card>
      </section>

      <div className="grid gap-8 lg:grid-cols-2">
        <section aria-labelledby="pol-h" className="space-y-4">
          <SectionTitle id="pol-h">Policies</SectionTitle>
          <Async query={policyStats}>
            {(s) => {
              const byStatus: Datum[] = POLICY_STATUSES.map((st) => ({
                key: st.key,
                label: humanize(st.key),
                value: s.by_status[st.key] ?? 0,
                color: st.color,
                glyph: st.glyph,
                ink: st.ink,
              }));
              const byProduct: Datum[] = PRODUCT_ORDER.map((type) => ({
                key: type,
                label: PRODUCT_NAME[type],
                value: s.by_product[type] ?? 0,
                color: PRODUCT_ACCENT[type].stroke,
                icon: <ProductIcon type={type} className="h-4 w-4" />,
              }));
              return (
                <>
                  <dl className="grid grid-cols-2 gap-4">
                    <StatCard
                      label="Total policies"
                      value={s.total}
                      hint={`${s.by_status.ACTIVE ?? 0} active`}
                      icon={<Glyph path={ICON.shield} />}
                    />
                    <StatCard label="Active premium / yr" value={formatInr(s.active_premium_total_inr)} icon={<Glyph path={ICON.rupee} />} />
                  </dl>
                  <ChartCard
                    title="Policies by product"
                    subtitle="Number of policies, all statuses"
                    data={byProduct}
                    valueHeader="Policies"
                    labelHeader="Product"
                    emptyTitle="No policies yet"
                    emptyText="Policies appear here as soon as clients buy one."
                  >
                    <BarList data={byProduct} />
                  </ChartCard>
                  <ChartCard
                    title="Policies by status"
                    subtitle="Where every policy is in its life"
                    data={byStatus}
                    valueHeader="Policies"
                    labelHeader="Status"
                    showShare
                    emptyTitle="No policies yet"
                    emptyText="Once a policy exists you can see how many are active, awaiting payment, expired or cancelled."
                  >
                    <SegmentedBar data={byStatus} nouns={["policy", "policies"]} />
                  </ChartCard>
                </>
              );
            }}
          </Async>
        </section>

        <section aria-labelledby="clm-h" className="space-y-4">
          <SectionTitle id="clm-h">Claims</SectionTitle>
          <Async query={claimStats}>
            {(s) => {
              const byStatus: Datum[] = CLAIM_STAGES.map((st) => ({
                key: st.key,
                label: humanize(st.key),
                value: s.by_status[st.key] ?? 0,
                color: st.color,
                glyph: st.glyph,
                ink: st.ink,
              }));
              const waiting = (s.by_status.SUBMITTED ?? 0) + (s.by_status.UNDER_REVIEW ?? 0);
              const value: Datum[] = [
                { key: "claimed", label: "Claimed", value: s.total_claimed_inr, text: formatInr(s.total_claimed_inr), color: MONEY_BLUE },
                { key: "approved", label: "Approved", value: s.total_approved_inr, text: formatInr(s.total_approved_inr), color: MONEY_BLUE },
                { key: "paid", label: "Paid out", value: s.total_paid_inr, text: formatInr(s.total_paid_inr), color: MONEY_BLUE },
              ];
              return (
                <>
                  <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                    <StatCard
                      label="Total claims"
                      value={s.total}
                      hint={waiting > 0 ? `${waiting} awaiting a decision` : "Nothing waiting"}
                      icon={<Glyph path={ICON.inbox} />}
                    />
                    <StatCard label="Claimed" value={formatInr(s.total_claimed_inr)} icon={<Glyph path={ICON.doc} />} />
                    <StatCard label="Paid out" value={formatInr(s.total_paid_inr)} hint={`${formatInr(s.total_approved_inr)} approved`} icon={<Glyph path={ICON.check} />} />
                  </dl>
                  <ChartCard
                    title="Claims by status"
                    subtitle="Lighter blue = earlier in the pipeline"
                    actions={
                      <Link to="/admin/claims" className="text-sm font-medium text-teal-700 hover:underline">
                        Open queue
                      </Link>
                    }
                    data={byStatus}
                    valueHeader="Claims"
                    labelHeader="Status"
                    showShare
                    emptyTitle="No claims yet"
                    emptyText="Claims show up here as soon as a client files one."
                  >
                    <SegmentedBar data={byStatus} nouns={["claim", "claims"]} />
                  </ChartCard>
                  <ChartCard
                    title="Claim value, rupees"
                    subtitle="Claimed, approved and paid out, on one scale"
                    data={value}
                    valueHeader="Amount"
                    labelHeader="Stage"
                    emptyTitle="No claim value yet"
                    emptyText="Amounts appear once a claim is filed and decided."
                  >
                    <BarList data={value} />
                  </ChartCard>
                </>
              );
            }}
          </Async>
        </section>

        <section aria-labelledby="bil-h" className="space-y-4 lg:col-span-2">
          <SectionTitle id="bil-h">Billing</SectionTitle>
          <Async query={summary}>
            {(s) => {
              const flows: Datum[] = [
                { key: "collected", label: "Premiums collected", value: s.premiums_collected_inr, text: formatInr(s.premiums_collected_inr), color: MONEY_BLUE },
                { key: "paid", label: "Claims paid", value: s.claims_paid_inr, text: formatInr(s.claims_paid_inr), color: MONEY_BLUE },
                { key: "payouts", label: "Pending payouts", value: s.pending_payouts_inr, text: formatInr(s.pending_payouts_inr), color: MONEY_BLUE },
                { key: "invoices", label: "Open invoices", value: s.open_invoices_inr, text: formatInr(s.open_invoices_inr), color: MONEY_BLUE },
              ];
              return (
                <>
                  <dl className="grid grid-cols-2 gap-4 lg:grid-cols-5">
                    <StatCard label="Premiums collected" value={formatInr(s.premiums_collected_inr)} icon={<Glyph path={ICON.rupee} />} />
                    <StatCard label="Claims paid" value={formatInr(s.claims_paid_inr)} icon={<Glyph path={ICON.check} />} />
                    <StatCard label="Pending payouts" value={formatInr(s.pending_payouts_inr)} icon={<Glyph path={ICON.clock} />} />
                    <StatCard label="Open invoices" value={formatInr(s.open_invoices_inr)} icon={<Glyph path={ICON.doc} />} />
                    <StatCard
                      label="Net position"
                      value={formatInr(s.net_position_inr)}
                      hint={<NetPositionHint value={s.net_position_inr} />}
                      icon={<Glyph path={ICON.trend} />}
                    />
                  </dl>
                  <ChartCard
                    title="Money in and out, rupees"
                    subtitle="Premiums collected, claims paid, and what is still owed either way, on one scale. Net position = collected − paid."
                    data={flows}
                    valueHeader="Amount"
                    labelHeader="Flow"
                    emptyTitle="No money has moved yet"
                    emptyText="Collected premiums, payouts and open invoices will be charted here."
                  >
                    <BarList data={flows} />
                  </ChartCard>
                </>
              );
            }}
          </Async>
        </section>
      </div>
    </>
  );
}
