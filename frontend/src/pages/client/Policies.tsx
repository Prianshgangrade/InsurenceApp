import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { Invoice, Policy, PolicyStatus } from "../../api/types.ts";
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
  RiskBadge,
  SelectField,
  StatusBadge,
  TextAreaField,
  tableClasses as t,
} from "../../components/ui.tsx";
import { PolicyCard } from "../../components/journey/PolicyCard.tsx";
import { PRODUCTS } from "../../domain/products.ts";
import { formatDate, formatDateTime, formatInr, humanize } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

export const POLICY_STATUSES: PolicyStatus[] = ["PENDING_PAYMENT", "ACTIVE", "CANCELLED", "EXPIRED"];

function coveragePeriod(p: Pick<Policy, "start_date" | "end_date">): string {
  return p.start_date && p.end_date ? `${formatDate(p.start_date)} – ${formatDate(p.end_date)}` : "Starts once paid";
}

function PaymentCell({ invoice }: { invoice: Invoice | undefined }) {
  if (!invoice) return <span className="text-slate-400">—</span>;
  if (invoice.status === "PAID" && !invoice.policy_synced) return <StatusBadge value="PENDING" />;
  return <StatusBadge value={invoice.status} />;
}

export function PolicyListPage() {
  const [status, setStatus] = useState<PolicyStatus | "">("");
  const [page, setPage] = usePageState(status);
  const policies = useQuery({
    queryKey: ["policies", "list", { status, page }],
    queryFn: () => api.policies.list({ status: status || undefined, page, page_size: PAGE_SIZE }),
  });
  // Payment status per policy comes from the invoices (one per policy); fetched once for the whole list.
  const invoices = useQuery({ queryKey: ["invoices", "by-policy"], queryFn: () => api.billing.invoices({ page_size: 100 }) });
  const invoiceByPolicy = new Map(invoices.data?.items.map((i) => [i.policy_id, i]));

  return (
    <>
      <PageHeader
        title="My policies"
        subtitle="Cover you've bought, with payment status and coverage period."
        actions={
          <Link to="/client/quotes/new">
            <Button>Get a quote</Button>
          </Link>
        }
      />
      <div className="mb-4 max-w-xs">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as PolicyStatus | "")}>
          <option value="">All statuses</option>
          {POLICY_STATUSES.map((s) => (
            <option key={s} value={s}>
              {humanize(s)}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={policies}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No policies found">
              <Link to="/client/quotes/new" className="text-teal-700 hover:underline">
                Get a quote
              </Link>{" "}
              to buy your first policy.
            </EmptyState>
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Policy", "Product", "Coverage", "Premium / yr", "Status", "Payment", "Coverage period"].map((h) => (
                        <th key={h} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((p) => (
                      <tr key={p.id} className={t.row}>
                        <td className={t.td}>
                          <Link to={`/client/policies/${p.id}`} className="font-medium text-teal-700 hover:underline">
                            {p.policy_number}
                          </Link>
                        </td>
                        <td className={t.td}>{PRODUCTS[p.product_type].label}</td>
                        <td className={t.td}>{formatInr(p.coverage_amount_inr)}</td>
                        <td className={t.td}>{formatInr(p.annual_premium_inr)}</td>
                        <td className={t.td}>
                          <StatusBadge value={p.status} />
                        </td>
                        <td className={t.td}>
                          <PaymentCell invoice={invoiceByPolicy.get(p.id)} />
                        </td>
                        <td className={t.td}>{coveragePeriod(p)}</td>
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

function CancelPolicy({ policy }: { policy: Policy }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const cancel = useMutation({
    mutationFn: () => api.policies.cancel(policy.id, reason.trim() || undefined),
    onSuccess: async () => {
      setOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["policy", policy.id] }),
        queryClient.invalidateQueries({ queryKey: ["policies"] }),
        queryClient.invalidateQueries({ queryKey: ["invoices"] }),
      ]);
    },
  });
  const tooLong = reason.length > 500;

  if (!open) {
    return (
      <Button variant="danger" onClick={() => setOpen(true)}>
        Cancel policy
      </Button>
    );
  }
  return (
    <div role="group" aria-label="Confirm cancellation" className="space-y-3 rounded-lg border border-red-200 bg-red-50 p-4">
      <p className="text-sm font-medium text-red-900">
        Cancel {policy.policy_number}? This can't be undone
        {policy.status === "ACTIVE" ? " and no refund is issued." : "; the unpaid invoice will be voided."}
      </p>
      <TextAreaField
        label="Reason (optional)"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        error={tooLong ? "Reason can be at most 500 characters." : undefined}
      />
      <ErrorNotice error={cancel.error} />
      <div className="flex gap-2">
        <Button variant="danger" loading={cancel.isPending} disabled={tooLong} onClick={() => cancel.mutate()}>
          Confirm cancellation
        </Button>
        <Button variant="secondary" onClick={() => setOpen(false)}>
          Keep policy
        </Button>
      </div>
    </div>
  );
}

function PolicyView({ policy }: { policy: Policy }) {
  const invoice = useQuery({ queryKey: ["invoice", policy.invoice_id], queryFn: () => api.billing.invoice(policy.invoice_id) });
  const cancellable = policy.status === "PENDING_PAYMENT" || policy.status === "ACTIVE";

  return (
    <>
      <PageHeader
        title={policy.policy_number}
        subtitle={`${PRODUCTS[policy.product_type].label} · created ${formatDateTime(policy.created_at)}`}
        actions={<StatusBadge value={policy.status} />}
      />
      <div className="mb-6">
        <PolicyCard policy={policy} />
      </div>
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Cover">
            <DescriptionList
              items={[
                { label: "Coverage", value: formatInr(policy.coverage_amount_inr) },
                { label: "Deductible", value: formatInr(policy.deductible_inr) },
                { label: "Annual premium", value: formatInr(policy.annual_premium_inr) },
                { label: "Risk", value: <RiskBadge tier={policy.risk_tier} score={policy.risk_score} /> },
                { label: "Start date", value: formatDate(policy.start_date) },
                { label: "End date", value: formatDate(policy.end_date) },
                ...(policy.status === "CANCELLED"
                  ? [
                      { label: "Cancelled", value: formatDateTime(policy.cancelled_at) },
                      { label: "Reason", value: policy.cancel_reason ?? "—" },
                    ]
                  : []),
              ]}
            />
          </Card>
          {cancellable && (
            <Card title="Cancel this policy">
              <CancelPolicy policy={policy} />
            </Card>
          )}
        </div>
        <aside className="space-y-6">
          <Card title="Payment">
            <Async query={invoice}>
              {(inv) => (
                <div className="space-y-3 text-sm">
                  <DescriptionList
                    items={[
                      { label: "Invoice", value: inv.invoice_number },
                      { label: "Amount", value: formatInr(inv.amount_inr) },
                      { label: "Status", value: <PaymentCell invoice={inv} /> },
                      { label: inv.status === "PAID" ? "Paid" : "Due", value: inv.status === "PAID" ? formatDateTime(inv.paid_at) : formatDate(inv.due_date) },
                    ]}
                  />
                  {inv.status === "OPEN" && (
                    <Link to="/client/billing">
                      <Button className="w-full">Pay now</Button>
                    </Link>
                  )}
                  {inv.status === "PAID" && (
                    <Link to={`/client/billing?receipt=${inv.id}`}>
                      <Button variant="secondary" className="w-full">
                        View receipt
                      </Button>
                    </Link>
                  )}
                  {inv.status === "PAID" && !inv.policy_synced && (
                    <Notice tone="warning">Payment received; activation is still being finished.</Notice>
                  )}
                </div>
              )}
            </Async>
          </Card>
          {policy.status === "ACTIVE" && (
            <Card title="Need to claim?">
              <Link to={`/client/claims/new?policy=${policy.id}`}>
                <Button variant="secondary" className="w-full">
                  File a claim
                </Button>
              </Link>
            </Card>
          )}
        </aside>
      </div>
    </>
  );
}

export function PolicyDetailPage() {
  const { id = "" } = useParams();
  const policy = useQuery({ queryKey: ["policy", id], queryFn: () => api.policies.get(id) });
  return <Async query={policy}>{(p) => <PolicyView policy={p} />}</Async>;
}
