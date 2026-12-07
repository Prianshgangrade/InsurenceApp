import { type ReactNode, useEffect, useRef } from "react";
import type { Plan } from "../api/types.ts";
import { formatRate, indicativePremium, tagLabel } from "../domain/planRules.ts";
import { PRODUCTS } from "../domain/products.ts";
import { formatInr } from "../lib/format.ts";
import { Badge, Button } from "./ui.tsx";

/** Side-by-side comparison of up to 3 plans (indicative prices only; a quote gives the real price). */
export function CompareDialog({ plans, onClose }: { plans: Plan[]; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Compare prices at one common cover amount: the highest minimum, if every plan can offer it.
  const common = Math.max(...plans.map((p) => p.min_coverage_inr));
  const comparable = plans.every((p) => common <= p.max_coverage_inr);
  const premiums = plans.map((p) => (comparable ? indicativePremium(common, p.indicative_rate_bps) : null));
  const lowest = comparable ? Math.min(...(premiums as number[])) : null;

  const rows: { label: string; cell: (p: Plan, i: number) => ReactNode }[] = [
    { label: "Insurance type", cell: (p) => PRODUCTS[p.product_type].label },
    { label: "Cover", cell: (p) => `${formatInr(p.min_coverage_inr)} – ${formatInr(p.max_coverage_inr)}` },
    { label: "Indicative rate", cell: (p) => `${formatRate(p.indicative_rate_bps)} of cover / yr` },
    {
      label: comparable ? `Yearly cost for ${formatInr(common)}` : "Yearly cost",
      cell: (_p, i) =>
        premiums[i] === null ? (
          "—"
        ) : (
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-slate-900">{formatInr(premiums[i])}</span>
            {premiums[i] === lowest && plans.length > 1 && <Badge tone="green">Lowest</Badge>}
          </span>
        ),
    },
    {
      label: "Benefits",
      cell: (p) => (
        <ul className="list-disc space-y-0.5 pl-4">
          {p.benefits.map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      ),
    },
    {
      label: "Not covered",
      cell: (p) =>
        p.exclusions.length === 0 ? (
          "—"
        ) : (
          <ul className="list-disc space-y-0.5 pl-4">
            {p.exclusions.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        ),
    },
    {
      label: "Good for",
      cell: (p) => (
        <span className="flex flex-wrap gap-1">
          {p.tags.map((t) => (
            <Badge key={t}>{tagLabel(t)}</Badge>
          ))}
        </span>
      ),
    },
  ];

  return (
    <div className="animate-fade-in fixed inset-0 z-40 flex items-end justify-center bg-slate-900/50 p-0 sm:items-center sm:p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Compare plans" className="animate-slide-up max-h-[90vh] w-full max-w-5xl overflow-auto rounded-t-2xl bg-white p-5 shadow-2xl sm:rounded-2xl">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-semibold tracking-tight text-slate-900">Compare plans</h2>
            <p className="text-sm text-slate-600">Prices are indicative. A quote gives your real price.</p>
          </div>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
        <div className="overflow-x-auto">
          <table aria-label="Plan comparison" className="min-w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                <th className="w-40 border-b border-slate-200 p-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-500" />
                {plans.map((p) => (
                  <th key={p.id} scope="col" className="min-w-52 border-b border-slate-200 bg-slate-50 p-3 text-left align-top">
                    <span className="block text-base font-semibold text-slate-900">{p.name}</span>
                    {p.tagline && <span className="block text-xs font-normal text-slate-600">{p.tagline}</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.label}>
                  <th scope="row" className="border-b border-slate-100 p-3 text-left align-top text-xs font-semibold uppercase tracking-wide text-slate-500">
                    {r.label}
                  </th>
                  {plans.map((p, i) => (
                    <td key={p.id} className="border-b border-slate-100 p-3 align-top text-slate-800">
                      {r.cell(p, i)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
