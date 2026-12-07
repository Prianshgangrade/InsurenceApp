import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/endpoints.ts";
import type { PolicyStatus, ProductType } from "../../api/types.ts";
import {
  Async,
  Card,
  EmptyState,
  PageHeader,
  Pagination,
  RiskBadge,
  SelectField,
  StatusBadge,
  TextField,
  tableClasses as t,
} from "../../components/ui.tsx";
import { PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import { formatDate, formatInr, humanize, UUID_RE } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";
import { POLICY_STATUSES } from "../client/Policies.tsx";

/** Read-only plan reference + live counts. The API has no product create/update routes (products are the fixed
 *  AUTO/HEALTH/HOME set in context/04 section 1.1), so this panel is informational. */
function PlansPanel() {
  const stats = useQuery({ queryKey: ["stats", "policies"], queryFn: api.policies.stats });
  return (
    <Card title="Insurance plans">
      <div className={t.wrap}>
        <table className={t.table}>
          <thead>
            <tr>
              {["Plan", "Coverage range", "Base rate", "Risk inputs", "Policies"].map((h) => (
                <th key={h} scope="col" className={t.th}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PRODUCT_ORDER.map((type) => {
              const p = PRODUCTS[type];
              return (
                <tr key={type} className={t.row}>
                  <td className={`${t.td} font-medium`}>{p.label}</td>
                  <td className={t.td}>
                    {formatInr(p.coverageMin)} – {formatInr(p.coverageMax)}
                  </td>
                  <td className={t.td}>{(p.baseRateBps / 100).toFixed(2)}% of cover / yr</td>
                  <td className={t.td}>{p.riskFields.map((f) => f.label).join(", ")}</td>
                  <td className={t.td}>{stats.data ? stats.data.by_product[type] : "…"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-xs text-slate-500">
        Coverage ranges and base rates come from the underwriting rules. Manage the plans clients can choose from under Plans.
      </p>
    </Card>
  );
}

export function AdminPoliciesPage() {
  const [status, setStatus] = useState<PolicyStatus | "">("");
  const [product, setProduct] = useState<ProductType | "">("");
  const [owner, setOwner] = useState("");
  const ownerTrim = owner.trim().toLowerCase();
  const ownerInvalid = ownerTrim !== "" && !UUID_RE.test(ownerTrim);
  const filterKey = `${status}|${product}|${ownerInvalid ? "" : ownerTrim}`;
  const [page, setPage] = usePageState(filterKey);

  const policies = useQuery({
    queryKey: ["policies", "admin", { status, product, owner: ownerInvalid ? "" : ownerTrim, page }],
    queryFn: () =>
      api.policies.list({
        status: status || undefined,
        product_type: product || undefined,
        owner_user_id: ownerTrim && !ownerInvalid ? ownerTrim : undefined,
        page,
        page_size: PAGE_SIZE,
      }),
  });

  return (
    <>
      <PageHeader title="Policies" subtitle="Every policy on the platform." />
      <div className="space-y-6">
        <PlansPanel />
        <Card title="All policies">
          <div className="mb-4 grid gap-4 sm:grid-cols-3">
            <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as PolicyStatus | "")}>
              <option value="">All statuses</option>
              {POLICY_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {humanize(s)}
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
            <TextField
              label="Owner (user id)"
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              placeholder="UUID"
              error={ownerInvalid ? "Enter a full user id (UUID)." : undefined}
            />
          </div>
          <Async query={policies}>
            {(data) =>
              data.items.length === 0 ? (
                <EmptyState title="No policies match these filters" />
              ) : (
                <>
                  <div className={t.wrap}>
                    <table className={t.table}>
                      <thead>
                        <tr>
                          {["Policy", "Owner", "Product", "Coverage", "Premium / yr", "Risk", "Status", "Period"].map((h) => (
                            <th key={h} scope="col" className={t.th}>
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {data.items.map((p) => (
                          <tr key={p.id} className={t.row}>
                            <td className={`${t.td} font-medium`}>
                              {p.policy_number}
                            </td>
                            <td className={t.td}>
                              <button
                                type="button"
                                title={`Filter by owner ${p.owner_user_id}`}
                                onClick={() => setOwner(p.owner_user_id)}
                                className="font-mono text-xs text-teal-700 hover:underline"
                              >
                                {p.owner_user_id.slice(0, 8)}
                              </button>
                            </td>
                            <td className={t.td}>{PRODUCTS[p.product_type].label}</td>
                            <td className={t.td}>{formatInr(p.coverage_amount_inr)}</td>
                            <td className={t.td}>{formatInr(p.annual_premium_inr)}</td>
                            <td className={t.td}>
                              <RiskBadge tier={p.risk_tier} score={p.risk_score} />
                            </td>
                            <td className={t.td}>
                              <StatusBadge value={p.status} />
                            </td>
                            <td className={t.td}>
                              {p.start_date && p.end_date ? `${formatDate(p.start_date)} – ${formatDate(p.end_date)}` : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
                </>
              )
            }
          </Async>
        </Card>
      </div>
    </>
  );
}
