// The ADMIN agents (context/01 section 8, 02 section 11.2, 04 sections 10.10-10.12): fraud watch, the copilot that
// auto-approves small claims, and the security analyst. Every one only advises except the copilot, which approves
// within the per-product limit; the admin still makes every other decision.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { CopilotDecision, FraudLevel, FraudReport, ProductType } from "../../api/types.ts";
import { Async, Badge, Button, Card, EmptyState, ErrorNotice, Notice, PageHeader, Pagination, SelectField, StatusBadge, tableClasses as t } from "../../components/ui.tsx";
import { PRODUCT_ORDER, PRODUCTS } from "../../domain/products.ts";
import { shortId } from "../../domain/securityRules.ts";
import { formatDateTime, formatInr, humanize } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

const LEVEL_TONE = { LOW: "green", MEDIUM: "amber", HIGH: "red" } as const;

export function FraudLevelBadge({ level, score }: { level: FraudLevel; score: number }) {
  return (
    <Badge tone={LEVEL_TONE[level]}>
      {humanize(level)} · {score}
    </Badge>
  );
}

function Signals({ report }: { report: FraudReport }) {
  if (report.signals.length === 0) return <p className="text-sm text-slate-600">No warning signs.</p>;
  return (
    <ul className="space-y-1 text-sm">
      {report.signals.map((s) => (
        <li key={s.code}>
          <span className="font-medium">{humanize(s.code)}</span> <span className="text-slate-500">+{s.points}</span>
          <span className="text-slate-700"> — {s.detail}</span>
        </li>
      ))}
    </ul>
  );
}

// ---- fraud watch (agent D) ---------------------------------------------------------------------------------------
type LevelFilter = FraudLevel | "ALL";

export function AdminFraudPage() {
  const [level, setLevel] = useState<LevelFilter>("ALL");
  const [page, setPage] = usePageState(`fraud-${level}`);
  const q = useQuery({
    queryKey: ["agents", "fraud", { level, page }],
    queryFn: () => api.agents.fraudReports({ level: level === "ALL" ? undefined : level, page, page_size: PAGE_SIZE }),
  });
  return (
    <>
      <PageHeader
        title="Fraud watch"
        subtitle="Warning signs on open claims, highest score first. A report is advice for the reviewer: it never rejects a claim."
      />
      <Card
        title="Reports"
        actions={
          <div className="w-40">
            <SelectField label="Level" value={level} onChange={(e) => setLevel(e.target.value as LevelFilter)}>
              <option value="ALL">All</option>
              <option value="HIGH">High</option>
              <option value="MEDIUM">Medium</option>
              <option value="LOW">Low</option>
            </SelectField>
          </div>
        }
      >
        <Async query={q} label="Loading fraud reports…">
          {(data) =>
            data.items.length === 0 ? (
              <EmptyState title="No reports yet">Claims are scanned on each pass of the agent, or from Copilot → Run now.</EmptyState>
            ) : (
              <>
                <ul className="space-y-3">
                  {data.items.map((r) => (
                    <li key={r.claim_id} data-testid="fraud-report" className="rounded-xl border border-slate-200 px-4 py-3">
                      <div className="flex flex-wrap items-center gap-3">
                        <Link to={`/admin/claims/${r.claim_id}`} className="font-semibold text-teal-700 hover:underline">
                          {r.claim_number}
                        </Link>
                        <FraudLevelBadge level={r.level} score={r.score} />
                        <StatusBadge value={r.claim_status} />
                        <span className="text-sm text-slate-600">
                          {PRODUCTS[r.product_type].label} · {formatInr(r.claimed_amount_inr)}
                        </span>
                        <span className="ml-auto text-xs text-slate-500">{formatDateTime(r.updated_at)}</span>
                      </div>
                      <p className="mt-2 text-sm text-slate-800">{r.explanation}</p>
                      <div className="mt-2">
                        <Signals report={r} />
                      </div>
                    </li>
                  ))}
                </ul>
                <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
              </>
            )
          }
        </Async>
      </Card>
    </>
  );
}

/** On /admin/claims/:id: the claim's fraud report, with a re-scan. */
export function FraudCard({ claimId }: { claimId: string }) {
  const queryClient = useQueryClient();
  const report = useQuery({ queryKey: ["agents", "fraud", claimId], queryFn: () => api.agents.fraudReport(claimId) });
  const scan = useMutation({
    mutationFn: () => api.agents.scanClaim(claimId),
    onSuccess: (r) => {
      queryClient.setQueryData(["agents", "fraud", claimId], r);
      void queryClient.invalidateQueries({ queryKey: ["agents", "fraud"], exact: false });
    },
  });
  return (
    <Card
      title="Fraud watch"
      actions={
        <Button size="sm" variant="secondary" loading={scan.isPending} onClick={() => scan.mutate()}>
          {report.data ? "Scan again" : "Scan now"}
        </Button>
      }
    >
      <div data-testid="fraud-card">
        <ErrorNotice error={scan.error} title="The scan failed" />
        <Async query={report} label="Loading fraud report…">
          {(r) =>
            r === null ? (
              <p className="text-sm text-slate-600">Not scanned yet.</p>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <FraudLevelBadge level={r.level} score={r.score} />
                  <span className="text-xs text-slate-500">Updated {formatDateTime(r.updated_at)}</span>
                </div>
                <p className="text-sm text-slate-800">{r.explanation}</p>
                <Signals report={r} />
                <p className="text-xs text-slate-500">Advice only: the decision stays with you.</p>
              </div>
            )
          }
        </Async>
      </div>
    </Card>
  );
}

// ---- admin copilot (agent E) -------------------------------------------------------------------------------------
type DecisionFilter = CopilotDecision["decision"] | "ALL";

export function AdminCopilotPage() {
  const queryClient = useQueryClient();
  const [decision, setDecision] = useState<DecisionFilter>("ALL");
  const [page, setPage] = usePageState(`copilot-${decision}`);
  const status = useQuery({ queryKey: ["agents", "copilot"], queryFn: api.agents.copilot });
  const decisions = useQuery({
    queryKey: ["agents", "copilot", "decisions", { decision, page }],
    queryFn: () => api.agents.copilotDecisions({ decision: decision === "ALL" ? undefined : decision, page, page_size: PAGE_SIZE }),
  });
  const run = useMutation({
    mutationFn: api.agents.runCopilot,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["agents"] });
      await queryClient.invalidateQueries({ queryKey: ["claims"] });
    },
  });
  return (
    <>
      <PageHeader
        title="Copilot"
        subtitle="Approves a submitted claim on its own only when it is within the limit for its product and the assessment, the fraud check and the client's standing are all clear. Everything else stays with you."
        actions={
          <Button loading={run.isPending} onClick={() => run.mutate()}>
            Run now
          </Button>
        }
      />
      <div className="space-y-6">
        <ErrorNotice error={run.error} title="The run failed" />
        {run.data && (
          <Notice tone="success">
            <span data-testid="copilot-run">
              Run finished: {run.data.scanned} scanned, {run.data.evaluated} evaluated, {run.data.auto_approved} approved, {run.data.left_for_admin} left for
              you, {run.data.waiting} waiting.
            </span>
          </Notice>
        )}
        <Card title="Status">
          <Async query={status} label="Loading copilot status…">
            {(s) => (
              <div className="space-y-3">
                <p className="text-sm">
                  {s.enabled ? <Badge tone="green">On</Badge> : <Badge tone="slate">Off</Badge>}{" "}
                  <span className="text-slate-600">
                    {s.enabled ? "Small claims within the limits below can be approved automatically." : "Off: the copilot approves nothing; fraud scans still run."}
                  </span>
                </p>
                <dl className="grid gap-3 sm:grid-cols-3" aria-label="Auto-approval limits">
                  {PRODUCT_ORDER.map((p: ProductType) => (
                    <div key={p} className="rounded-xl bg-slate-50 px-3 py-2">
                      <dt className="text-xs text-slate-500">{PRODUCTS[p].label}</dt>
                      <dd className="font-semibold">up to {formatInr(s.limits_inr[p])}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </Async>
        </Card>
        <Card
          title="Decisions"
          actions={
            <div className="w-48">
              <SelectField label="Decision" value={decision} onChange={(e) => setDecision(e.target.value as DecisionFilter)}>
                <option value="ALL">All</option>
                <option value="AUTO_APPROVED">Auto-approved</option>
                <option value="LEFT_FOR_ADMIN">Left for admin</option>
              </SelectField>
            </div>
          }
        >
          <Async query={decisions} label="Loading decisions…">
            {(data) =>
              data.items.length === 0 ? (
                <EmptyState title="No decisions yet" />
              ) : (
                <>
                  <div className={t.wrap}>
                    <table aria-label="Copilot decisions" className={t.table}>
                      <thead>
                        <tr>
                          {["Claim", "Product", "Claimed", "Limit", "Decision", "Reasons", "When"].map((h) => (
                            <th key={h} scope="col" className={t.th}>
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {data.items.map((d) => (
                          <tr key={d.claim_id} className={t.row}>
                            <td className={t.td}>
                              <Link to={`/admin/claims/${d.claim_id}`} className="font-medium text-teal-700 hover:underline">
                                {d.claim_number}
                              </Link>
                            </td>
                            <td className={t.td}>{PRODUCTS[d.product_type].label}</td>
                            <td className={t.td}>{formatInr(d.claimed_amount_inr)}</td>
                            <td className={t.td}>{formatInr(d.limit_inr)}</td>
                            <td className={t.td}>
                              {d.decision === "AUTO_APPROVED" ? (
                                <Badge tone="green">Approved {d.approved_amount_inr !== null ? formatInr(d.approved_amount_inr) : ""}</Badge>
                              ) : (
                                <Badge tone="amber">Left for admin</Badge>
                              )}
                            </td>
                            <td className={t.td}>{d.reasons.length ? d.reasons.map(humanize).join(", ") : "—"}</td>
                            <td className={`${t.td} whitespace-nowrap`}>{formatDateTime(d.created_at)}</td>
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

// ---- security analyst (agent F) ----------------------------------------------------------------------------------
const SUGGESTION_TONE = { SUGGEST_BAN: "red", WATCH: "amber", LIKELY_FALSE_ALARM: "green" } as const;

/** On /admin/security: ranked suggestions. The analyst never bans; the admin bans on the person's page. */
export function AnalystSuggestions() {
  const q = useQuery({ queryKey: ["agents", "analyst"], queryFn: api.agents.banSuggestions });
  return (
    <Card title="Security analyst's suggestions">
      <p className="mb-4 text-sm text-slate-600">
        People with open incidents, ranked. A suggestion is advice: open the person to ban them, and edit the draft reason as you see fit.
      </p>
      <Async query={q} label="Loading suggestions…">
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No suggestions">Nobody has open incidents.</EmptyState>
          ) : (
            <ul className="space-y-3">
              {data.items.map((s) => (
                <li key={s.user_id} data-testid="ban-suggestion" className="rounded-xl border border-slate-200 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <Link to={`/admin/security/users/${s.user_id}`} className="font-mono text-xs text-teal-700 hover:underline" title={s.user_id}>
                      {shortId(s.user_id)}
                    </Link>
                    <Badge tone={SUGGESTION_TONE[s.suggestion]}>{humanize(s.suggestion)}</Badge>
                    <span className="text-sm text-slate-600">
                      Score {s.score} · {s.open_incident_count} open
                    </span>
                    <span className="ml-auto text-xs text-slate-500">Last {formatDateTime(s.last_incident_at)}</span>
                  </div>
                  <ul className="mt-2 list-disc space-y-0.5 pl-5 text-sm text-slate-700">
                    {s.reasons.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                  {s.draft_ban_reason && (
                    <p className="mt-2 text-sm">
                      <span className="text-slate-500">Draft ban reason: </span>
                      <span className="italic">{s.draft_ban_reason}</span>
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )
        }
      </Async>
    </Card>
  );
}
