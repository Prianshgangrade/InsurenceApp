import { useQueries, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { Claim, ClaimStatus, Page } from "../../api/types.ts";
import { ClaimActionPanel } from "../../components/ClaimActions.tsx";
import { FraudCard } from "./AdminAgents.tsx";
import { AssessmentCard, RecommendationBadge } from "../../components/journey/AssessmentCard.tsx";
import {
  Async,
  Card,
  DescriptionList,
  EmptyState,
  ErrorNotice,
  LoadingBlock,
  Notice,
  PageHeader,
  Pagination,
  RiskBadge,
  SelectField,
  StatusBadge,
  tableClasses as t,
} from "../../components/ui.tsx";
import { CLAIM_STATUSES, isTerminal, maxPayable } from "../../domain/claimRules.ts";
import { displayNumber, formatDate, formatDateTime, formatInr, humanize } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";
import { ClaimTimeline, ClaimTracker } from "../client/Claims.tsx";

type Filter = "OPEN" | "ALL" | ClaimStatus;
const OPEN_STATUSES: ClaimStatus[] = ["SUBMITTED", "UNDER_REVIEW"];
const OPEN_FETCH_SIZE = 100;

/** Underwriting risk score/tier for a claim = the risk assessment stored on the claim's policy. */
function PolicyRisk({ policyId }: { policyId: string }) {
  const policy = useQuery({ queryKey: ["policy", policyId], queryFn: () => api.policies.get(policyId), staleTime: 60_000 });
  if (policy.isPending) return <span className="text-slate-400">…</span>;
  if (policy.isError) return <span className="text-slate-400" title="Risk score unavailable">—</span>;
  return <RiskBadge tier={policy.data.risk_tier} score={policy.data.risk_score} />;
}

export function AdminClaimsPage() {
  const [filter, setFilter] = useState<Filter>("OPEN");
  const [page, setPage] = usePageState(filter);

  // "Open queue" = SUBMITTED + UNDER_REVIEW. The API filters by one status, so the queue merges both lists
  // (newest 100 of each) and pages the merged result locally.
  const openQueries = useQueries({
    queries: OPEN_STATUSES.map((status) => ({
      queryKey: ["claims", "queue", status],
      queryFn: () => api.claims.list({ status, page: 1, page_size: OPEN_FETCH_SIZE }),
      enabled: filter === "OPEN",
    })),
  });
  const single = useQuery({
    queryKey: ["claims", "admin", { filter, page }],
    queryFn: () => api.claims.list({ status: filter === "ALL" ? undefined : (filter as ClaimStatus), page, page_size: PAGE_SIZE }),
    enabled: filter !== "OPEN",
  });

  let view: { items: Claim[]; page: number; total: number; truncated: boolean } | null = null;
  let loading = false;
  let error: unknown = null;
  if (filter === "OPEN") {
    loading = openQueries.some((q) => q.isPending);
    error = openQueries.find((q) => q.isError)?.error ?? null;
    if (!loading && !error) {
      const pages = openQueries.map((q) => q.data as Page<Claim>);
      const merged = pages.flatMap((p) => p.items).sort((a, b) => b.created_at.localeCompare(a.created_at));
      view = {
        items: merged.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
        page,
        total: merged.length,
        truncated: pages.some((p) => p.total > p.items.length),
      };
    }
  } else {
    loading = single.isPending;
    error = single.error;
    if (single.data) view = { items: single.data.items, page: single.data.page, total: single.data.total, truncated: false };
  }

  return (
    <>
      <PageHeader
        title="Claims queue"
        subtitle="Triage, review and settle claims. Risk is the policy's underwriting score from when it was bought; the recommendation is the AI model's advice on this claim. You decide."
      />
      <div className="mb-4 max-w-xs">
        <SelectField label="Show" value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
          <option value="OPEN">Open queue (submitted + under review)</option>
          {CLAIM_STATUSES.map((s) => (
            <option key={s} value={s}>
              {humanize(s)}
            </option>
          ))}
          <option value="ALL">All claims</option>
        </SelectField>
      </div>
      {loading && <LoadingBlock />}
      {error !== null && <ErrorNotice error={error} />}
      {view &&
        (view.items.length === 0 ? (
          <EmptyState title={filter === "OPEN" ? "The queue is empty" : "No claims with this status"} />
        ) : (
          <>
            {view.truncated && (
              <div className="mb-3">
                <Notice tone="info">Showing the newest {OPEN_FETCH_SIZE} claims of each open status.</Notice>
              </div>
            )}
            <div className={t.wrap}>
              <table className={t.table}>
                <thead>
                  <tr>
                    {["Claim", "Policy", "Risk at purchase", "Recommendation", "Type", "Claimed", "Max payable", "Status", "Filed", "Actions"].map((h) => (
                      <th key={h} scope="col" className={t.th}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {view.items.map((c) => (
                    <tr key={c.id} className={t.row}>
                      <td className={t.td}>
                        <Link to={`/admin/claims/${c.id}`} className="font-medium text-teal-700 hover:underline">
                          {c.claim_number}
                        </Link>
                      </td>
                      <td className={t.td}>{displayNumber("POL", c.policy_id)}</td>
                      <td className={t.td}>
                        <PolicyRisk policyId={c.policy_id} />
                      </td>
                      <td className={t.td}>
                        <RecommendationBadge claimId={c.id} />
                      </td>
                      <td className={t.td}>{humanize(c.claim_type)}</td>
                      <td className={t.td}>{formatInr(c.claimed_amount_inr)}</td>
                      <td className={t.td}>{formatInr(maxPayable(c))}</td>
                      <td className={t.td}>
                        <StatusBadge value={c.status} />
                      </td>
                      <td className={t.td}>{formatDate(c.created_at)}</td>
                      <td className={`${t.td} min-w-64`}>
                        <ClaimActionPanel claim={c} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={view.page} pageSize={PAGE_SIZE} total={view.total} onPage={setPage} />
          </>
        ))}
    </>
  );
}

export function AdminClaimDetailPage() {
  const { id = "" } = useParams();
  const claim = useQuery({
    queryKey: ["claim", id],
    queryFn: () => api.claims.get(id),
    refetchInterval: (q) => (q.state.data && isTerminal(q.state.data.status) ? false : 10_000),
  });
  return (
    <Async query={claim}>
      {(c) => (
        <>
          <PageHeader
            title={c.claim_number}
            subtitle={
              <>
                {humanize(c.claim_type)} claim on {displayNumber("POL", c.policy_id)} · filed {formatDateTime(c.created_at)} ·{" "}
                <Link to="/admin/claims" className="text-teal-700 hover:underline">
                  Back to queue
                </Link>
              </>
            }
            actions={<StatusBadge value={c.status} />}
          />
          <Card className="mb-6">
            <ClaimTracker claim={c} />
          </Card>
          <div className="grid gap-6 lg:grid-cols-3">
            <div className="space-y-6 lg:col-span-2">
              <Card title="Decision">
                <ClaimActionPanel claim={c} />
              </Card>
              <AssessmentCard claim={c} />
              <FraudCard claimId={c.id} />
              <Card title="Claim">
                <DescriptionList
                  items={[
                    {
                      label: "Underwriting risk (at purchase)",
                      value: (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <PolicyRisk policyId={c.policy_id} />
                          <span className="text-xs text-slate-500">set when the policy was bought, not a rating of this claim</span>
                        </span>
                      ),
                    },
                    {
                      label: "Model recommendation",
                      value: (
                        <span className="inline-flex flex-wrap items-center gap-2">
                          <RecommendationBadge claimId={c.id} />
                          <span className="text-xs text-slate-500">advice only, you decide</span>
                        </span>
                      ),
                    },
                    { label: "Incident date", value: formatDate(c.incident_date) },
                    { label: "Amount claimed", value: formatInr(c.claimed_amount_inr) },
                    { label: "Max payable", value: formatInr(maxPayable(c)) },
                    { label: "Approved amount", value: c.approved_amount_inr === null ? "—" : formatInr(c.approved_amount_inr) },
                    { label: "Policy cover", value: `${formatInr(c.policy_snapshot.coverage_amount_inr)} · deductible ${formatInr(c.policy_snapshot.deductible_inr)}` },
                  ]}
                />
                <p className="mt-4 text-xs font-medium uppercase tracking-wide text-slate-500">Description</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{c.description}</p>
                {c.rejection_reason && (
                  <div className="mt-4">
                    <Notice tone="warning">
                      <strong>Rejection reason:</strong> {c.rejection_reason}
                    </Notice>
                  </div>
                )}
              </Card>
            </div>
            <Card title="History">
              <ClaimTimeline claim={c} />
            </Card>
          </div>
        </>
      )}
    </Async>
  );
}
