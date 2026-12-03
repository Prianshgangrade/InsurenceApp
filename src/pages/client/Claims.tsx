import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { Claim, ClaimStatus } from "../../api/types.ts";
import {
  Async,
  Button,
  Card,
  DescriptionList,
  EmptyState,
  ErrorNotice,
  Notice,
  PageHeader,
  Pagination,
  SelectField,
  StatusBadge,
  TextAreaField,
  TextField,
  tableClasses as t,
} from "../../components/ui.tsx";
import {
  CLAIM_STATUSES,
  CLAIM_TYPES,
  type ClaimFormValues,
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  isTerminal,
  validateClaimForm,
} from "../../domain/claimRules.ts";
import { displayNumber, formatDate, formatDateTime, formatInr, humanize, parseRupees, todayUtc } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";
import { ClaimStageNote, ClaimTimeline, ClaimTracker } from "../../components/journey/ClaimVisuals.tsx";

// ---- file a claim -------------------------------------------------------------------------------------------
export function ClaimNewPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const [values, setValues] = useState<ClaimFormValues>({
    policy_id: params.get("policy") ?? "",
    claim_type: "",
    incident_date: "",
    description: "",
    claimed_amount_inr: "",
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  // Only ACTIVE policies can have claims filed against them (04 section 2).
  const policies = useQuery({
    queryKey: ["policies", "active"],
    queryFn: () => api.policies.list({ status: "ACTIVE", page_size: 100 }),
  });
  const create = useMutation({
    mutationFn: api.claims.create,
    onSuccess: async (claim) => {
      await queryClient.invalidateQueries({ queryKey: ["claims"] });
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
      navigate(`/client/claims/${claim.id}`);
    },
  });

  const set = (patch: Partial<ClaimFormValues>) => setValues((v) => ({ ...v, ...patch }));

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    create.reset();
    const found = validateClaimForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0 || values.claim_type === "") return;
    create.mutate({
      policy_id: values.policy_id,
      claim_type: values.claim_type,
      incident_date: values.incident_date,
      description: values.description.trim(),
      claimed_amount_inr: parseRupees(values.claimed_amount_inr) as number,
    });
  }

  const serverFields: Record<string, string> = {};
  if (isApiError(create.error) && create.error.code === "VALIDATION_ERROR") {
    for (const d of create.error.details) serverFields[d.field.split(/[./]/).pop() ?? d.field] = d.issue;
  }
  const fieldError = (name: string) => errors[name] ?? serverFields[name];
  const noActive = policies.data && policies.data.items.length === 0;

  return (
    <>
      <PageHeader title="File a claim" subtitle="Tell us what happened. We'll review it and keep you updated." />
      <form onSubmit={onSubmit} noValidate className="max-w-2xl space-y-4">
        {noActive && (
          <Notice tone="warning">
            You have no active policies. Claims can only be filed against an active policy.{" "}
            <Link to="/client/policies" className="font-medium underline">
              View policies
            </Link>
          </Notice>
        )}
        <Card>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <SelectField
                label="Policy"
                value={values.policy_id}
                onChange={(e) => set({ policy_id: e.target.value })}
                error={fieldError("policy_id")}
                disabled={policies.isPending}
              >
                <option value="">{policies.isPending ? "Loading policies…" : "Select an active policy"}</option>
                {policies.data?.items.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.policy_number} — {humanize(p.product_type)} · {formatInr(p.coverage_amount_inr)} cover
                  </option>
                ))}
              </SelectField>
              {policies.isError && <ErrorNotice error={policies.error} />}
            </div>
            <SelectField
              label="Claim type"
              value={values.claim_type}
              onChange={(e) => set({ claim_type: e.target.value as ClaimFormValues["claim_type"] })}
              error={fieldError("claim_type")}
            >
              <option value="">Select a type</option>
              {CLAIM_TYPES.map((c) => (
                <option key={c} value={c}>
                  {humanize(c)}
                </option>
              ))}
            </SelectField>
            <TextField
              label="Incident date"
              type="date"
              max={todayUtc()}
              value={values.incident_date}
              onChange={(e) => set({ incident_date: e.target.value })}
              error={fieldError("incident_date")}
            />
            <div className="sm:col-span-2">
              <TextAreaField
                label="What happened?"
                value={values.description}
                onChange={(e) => set({ description: e.target.value })}
                error={fieldError("description")}
                hint={`${DESCRIPTION_MIN} to ${DESCRIPTION_MAX} characters`}
              />
            </div>
            <TextField
              label="Amount claimed (₹)"
              inputMode="numeric"
              value={values.claimed_amount_inr}
              onChange={(e) => set({ claimed_amount_inr: e.target.value })}
              error={fieldError("claimed_amount_inr")}
              hint="Whole rupees"
            />
          </div>
        </Card>
        <ErrorNotice error={create.error} title="We couldn't file your claim" />
        <div className="flex gap-3">
          <Button type="submit" loading={create.isPending}>
            Submit claim
          </Button>
          <Link to="/client/claims">
            <Button variant="secondary">Cancel</Button>
          </Link>
        </div>
      </form>
    </>
  );
}

// ---- list -------------------------------------------------------------------------------------------------
export function ClaimListPage() {
  const [status, setStatus] = useState<ClaimStatus | "">("");
  const [page, setPage] = usePageState(status);
  const claims = useQuery({
    queryKey: ["claims", "list", { status, page }],
    queryFn: () => api.claims.list({ status: status || undefined, page, page_size: PAGE_SIZE }),
  });
  return (
    <>
      <PageHeader
        title="My claims"
        subtitle="Track every claim from filing to payout."
        actions={
          <Link to="/client/claims/new">
            <Button>File a claim</Button>
          </Link>
        }
      />
      <div className="mb-4 max-w-xs">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as ClaimStatus | "")}>
          <option value="">All statuses</option>
          {CLAIM_STATUSES.map((s) => (
            <option key={s} value={s}>
              {humanize(s)}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={claims}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No claims found">
              <Link to="/client/claims/new" className="text-teal-700 hover:underline">
                File a claim
              </Link>{" "}
              if something has happened to your insured property or health.
            </EmptyState>
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Claim", "Policy", "Type", "Incident", "Claimed", "Approved", "Status"].map((h) => (
                        <th key={h} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((c) => (
                      <tr key={c.id} className={t.row}>
                        <td className={t.td}>
                          <Link to={`/client/claims/${c.id}`} className="font-medium text-teal-700 hover:underline">
                            {c.claim_number}
                          </Link>
                        </td>
                        <td className={t.td}>{displayNumber("POL", c.policy_id)}</td>
                        <td className={t.td}>{humanize(c.claim_type)}</td>
                        <td className={t.td}>{formatDate(c.incident_date)}</td>
                        <td className={t.td}>{formatInr(c.claimed_amount_inr)}</td>
                        <td className={t.td}>{c.approved_amount_inr === null ? "—" : formatInr(c.approved_amount_inr)}</td>
                        <td className={t.td}>
                          <StatusBadge value={c.status} />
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
    </>
  );
}

// ---- tracker + timeline (shared with the admin detail page) ----------------------------------------------------
// Implementation lives in components/journey/ClaimVisuals.tsx; re-exported so the admin page keeps its import path.
export { ClaimTimeline, ClaimTracker };

function PayoutCard({ claim }: { claim: Claim }) {
  const payout = useQuery({
    queryKey: ["payout", claim.payout_id],
    queryFn: () => api.billing.payout(claim.payout_id as string),
    enabled: Boolean(claim.payout_id),
    refetchInterval: claim.status === "PAID" ? false : 5000,
  });
  if (!claim.payout_id) return null;
  return (
    <Card title="Payout">
      <Async query={payout}>
        {(p) => (
          <DescriptionList
            items={[
              { label: "Payout", value: p.payout_number },
              { label: "Amount", value: formatInr(p.amount_inr) },
              { label: "Status", value: <StatusBadge value={p.status} /> },
              { label: "Paid on", value: formatDateTime(p.paid_at) },
            ]}
          />
        )}
      </Async>
    </Card>
  );
}

export function ClaimDetailPage() {
  const { id = "" } = useParams();
  // Live tracker: poll until the claim reaches a terminal state.
  const claim = useQuery({
    queryKey: ["claim", id],
    queryFn: () => api.claims.get(id),
    refetchInterval: (q) => (q.state.data && isTerminal(q.state.data.status) ? false : 5000),
  });
  return (
    <Async query={claim}>
      {(c) => (
        <>
          <PageHeader
            title={c.claim_number}
            subtitle={`${humanize(c.claim_type)} claim on ${displayNumber("POL", c.policy_id)} · filed ${formatDateTime(c.created_at)}`}
            actions={<StatusBadge value={c.status} />}
          />
          <Card className="mb-6">
            <ClaimTracker claim={c} />
            <ClaimStageNote status={c.status} />
            {!isTerminal(c.status) && (
              <p className="mt-3 flex items-center gap-2 text-xs text-slate-500">
                <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />
                Live — this page updates automatically.
              </p>
            )}
          </Card>
          <div className="grid gap-6 lg:grid-cols-3">
            <div className="space-y-6 lg:col-span-2">
              <Card title="Claim details">
                <DescriptionList
                  items={[
                    { label: "Incident date", value: formatDate(c.incident_date) },
                    { label: "Amount claimed", value: formatInr(c.claimed_amount_inr) },
                    { label: "Amount approved", value: c.approved_amount_inr === null ? "—" : formatInr(c.approved_amount_inr) },
                    { label: "Policy cover", value: `${formatInr(c.policy_snapshot.coverage_amount_inr)} (deductible ${formatInr(c.policy_snapshot.deductible_inr)})` },
                  ]}
                />
                <p className="mt-4 text-xs font-medium uppercase tracking-wide text-slate-500">Description</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-slate-800">{c.description}</p>
                {c.status === "REJECTED" && c.rejection_reason && (
                  <div className="mt-4">
                    <Notice tone="warning">
                      <strong>Rejection reason:</strong> {c.rejection_reason}
                    </Notice>
                  </div>
                )}
              </Card>
              <PayoutCard claim={c} />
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
