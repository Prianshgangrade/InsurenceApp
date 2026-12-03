import { useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { api } from "../../api/endpoints.ts";
import type { Assessment, ProductType, RiskTier } from "../../api/types.ts";
import {
  Async,
  Button,
  DescriptionList,
  EmptyState,
  PageHeader,
  Pagination,
  RiskBadge,
  SelectField,
  StatusBadge,
  tableClasses as t,
} from "../../components/ui.tsx";
import { PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import { formatDateTime, formatInr, humanize } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

const TIERS: RiskTier[] = ["LOW", "MEDIUM", "HIGH", "VERY_HIGH"];

/** 12500 bps -> "1.25×". */
const bpsToMultiplier = (bps: number) => `${(bps / 10_000).toFixed(2)}×`;

function AssessmentDetail({ a }: { a: Assessment }) {
  const total = a.factors.reduce((sum, f) => sum + f.points, 0);
  return (
    <div className="grid gap-6 bg-slate-50 p-4 md:grid-cols-2">
      <div>
        <h3 className="mb-2 text-sm font-semibold text-slate-900">Score factors</h3>
        <table className="w-full text-sm" aria-label="Score factors">
          <tbody>
            {a.factors.map((f) => (
              <tr key={f.code} className="border-b border-slate-200">
                <td className="py-1.5 font-mono text-xs text-slate-700">{f.code}</td>
                <td className="py-1.5 text-right">{f.points > 0 ? `+${f.points}` : f.points}</td>
              </tr>
            ))}
            <tr>
              <td className="pt-2 font-medium">Score (capped at 100)</td>
              <td className="pt-2 text-right font-semibold">
                {a.risk_score}
                {total !== a.risk_score && <span className="ml-1 text-xs font-normal text-slate-500">(sum {total})</span>}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="space-y-4">
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-900">Premium breakdown</h3>
          {a.premium_breakdown ? (
            <DescriptionList
              items={[
                { label: "Base rate", value: `${a.premium_breakdown.base_rate_bps} bps (${(a.premium_breakdown.base_rate_bps / 100).toFixed(2)}% of cover)` },
                { label: "Risk tier multiplier", value: `${a.premium_breakdown.tier_multiplier_bps} bps (${bpsToMultiplier(a.premium_breakdown.tier_multiplier_bps)})` },
                { label: "Deductible factor", value: `${a.premium_breakdown.deductible_factor_bps} bps (${bpsToMultiplier(a.premium_breakdown.deductible_factor_bps)})` },
                { label: "Annual premium", value: formatInr(a.annual_premium_inr) },
              ]}
            />
          ) : (
            <p className="text-sm text-slate-600">No premium: the risk was declined (score {a.risk_score}/100).</p>
          )}
        </div>
        <div>
          <h3 className="mb-2 text-sm font-semibold text-slate-900">Input</h3>
          <DescriptionList
            items={[
              { label: "Age", value: a.input.applicant_age },
              { label: "Prior claims", value: a.input.prior_claims_count },
              { label: "Coverage", value: formatInr(a.input.coverage_amount_inr) },
              { label: "Deductible", value: formatInr(a.input.deductible_inr) },
              ...Object.entries(a.input.risk_attributes).map(([k, v]) => ({
                label: humanize(k),
                value: typeof v === "boolean" ? (v ? "Yes" : "No") : String(v),
              })),
            ]}
          />
        </div>
      </div>
    </div>
  );
}

export function AdminUnderwritingPage() {
  const [decision, setDecision] = useState<"" | "APPROVED" | "DECLINED">("");
  const [tier, setTier] = useState<RiskTier | "">("");
  const [product, setProduct] = useState<ProductType | "">("");
  const [page, setPage] = usePageState(`${decision}|${tier}|${product}`);
  const [openId, setOpenId] = useState<string | null>(null);

  const q = useQuery({
    queryKey: ["assessments", { decision, tier, product, page }],
    queryFn: () =>
      api.underwriting.list({
        decision: decision || undefined,
        risk_tier: tier || undefined,
        product_type: product || undefined,
        page,
        page_size: PAGE_SIZE,
      }),
  });

  return (
    <>
      <PageHeader title="Underwriting assessments" subtitle="Every risk score the underwriting engine produced, with the factors behind it." />
      <div className="mb-4 grid gap-4 sm:grid-cols-3">
        <SelectField label="Decision" value={decision} onChange={(e) => setDecision(e.target.value as typeof decision)}>
          <option value="">All decisions</option>
          <option value="APPROVED">Approved</option>
          <option value="DECLINED">Declined</option>
        </SelectField>
        <SelectField label="Risk tier" value={tier} onChange={(e) => setTier(e.target.value as RiskTier | "")}>
          <option value="">All tiers</option>
          {TIERS.map((x) => (
            <option key={x} value={x}>
              {humanize(x)}
            </option>
          ))}
        </SelectField>
        <SelectField label="Product" value={product} onChange={(e) => setProduct(e.target.value as ProductType | "")}>
          <option value="">All products</option>
          {PRODUCT_ORDER.map((p) => (
            <option key={p} value={p}>
              {PRODUCTS[p].label}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={q}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No assessments match" />
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["When", "Product", "Coverage", "Risk", "Decision", "Premium / yr", ""].map((h, i) => (
                        <th key={`${h}-${i}`} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((a) => (
                      <Fragment key={a.id}>
                        <tr className={t.row}>
                          <td className={t.td}>{formatDateTime(a.created_at)}</td>
                          <td className={t.td}>{PRODUCTS[a.input.product_type].label}</td>
                          <td className={t.td}>{formatInr(a.input.coverage_amount_inr)}</td>
                          <td className={t.td}>
                            <RiskBadge tier={a.risk_tier} score={a.risk_score} />
                          </td>
                          <td className={t.td}>
                            <StatusBadge value={a.decision} />
                          </td>
                          <td className={t.td}>{a.annual_premium_inr === null ? "—" : formatInr(a.annual_premium_inr)}</td>
                          <td className={`${t.td} text-right`}>
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-expanded={openId === a.id}
                              onClick={() => setOpenId(openId === a.id ? null : a.id)}
                            >
                              {openId === a.id ? "Hide breakdown" : "Show breakdown"}
                            </Button>
                          </td>
                        </tr>
                        {openId === a.id && (
                          <tr>
                            <td colSpan={7} className="p-0">
                              <AssessmentDetail a={a} />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
            </>
          )
        }
      </Async>
    </>
  );
}
