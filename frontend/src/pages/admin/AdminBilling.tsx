import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { InvoiceStatus, LedgerAccount, Payout, PayoutStatus } from "../../api/types.ts";
import {
  Async,
  Badge,
  Button,
  EmptyState,
  ErrorNotice,
  Notice,
  PageHeader,
  Pagination,
  SelectField,
  StatCard,
  StatusBadge,
  Tabs,
  tableClasses as t,
} from "../../components/ui.tsx";
import { displayNumber, formatDate, formatDateTime, formatInr, humanize } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";
import { InvoiceStatusBadge } from "../client/Billing.tsx";

type Tab = "invoices" | "payouts" | "ledger" | "summary";

function InvoicesPanel() {
  const [status, setStatus] = useState<InvoiceStatus | "">("");
  const [page, setPage] = usePageState(status);
  const q = useQuery({
    queryKey: ["invoices", "admin", { status, page }],
    queryFn: () => api.billing.invoices({ status: status || undefined, page, page_size: PAGE_SIZE }),
  });
  return (
    <div className="space-y-4">
      <div className="max-w-xs">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as InvoiceStatus | "")}>
          <option value="">All invoices</option>
          {(["OPEN", "PAID", "VOID"] as const).map((s) => (
            <option key={s} value={s}>
              {humanize(s)}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={q}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No invoices" />
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Invoice", "Policy", "Amount", "Due", "Paid on", "Status"].map((h) => (
                        <th key={h} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((i) => (
                      <tr key={i.id} className={t.row}>
                        <td className={`${t.td} font-medium`}>{i.invoice_number}</td>
                        <td className={t.td}>{displayNumber("POL", i.policy_id)}</td>
                        <td className={t.td}>{formatInr(i.amount_inr)}</td>
                        <td className={t.td}>{formatDate(i.due_date)}</td>
                        <td className={t.td}>{formatDateTime(i.paid_at)}</td>
                        <td className={t.td}>
                          <InvoiceStatusBadge invoice={i} />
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
    </div>
  );
}

function DisburseButton({ payout }: { payout: Payout }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const retry = payout.status === "PAID" && !payout.claim_synced;
  const disburse = useMutation({
    mutationFn: () => api.billing.disburse(payout.id),
    onSettled: async () => {
      setConfirming(false);
      await Promise.all(
        ["payouts", "payout", "claim", "claims", "ledger", "summary", "stats"].map((k) => queryClient.invalidateQueries({ queryKey: [k] })),
      );
    },
  });
  if (payout.status === "PAID" && payout.claim_synced) return <span className="text-slate-400">—</span>;
  const upstream = isApiError(disburse.error) && (disburse.error.status === 502 || disburse.error.status === 504);
  return (
    <div className="space-y-2">
      {!confirming ? (
        <Button size="sm" onClick={() => setConfirming(true)} aria-label={`${retry ? "Retry sync for" : "Disburse"} ${payout.payout_number}`}>
          {retry ? "Retry sync" : "Disburse"}
        </Button>
      ) : (
        <div role="group" aria-label={`Confirm ${payout.payout_number}`} className="flex items-center gap-2">
          <Button size="sm" loading={disburse.isPending} onClick={() => disburse.mutate()}>
            Confirm {formatInr(payout.amount_inr)}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </div>
      )}
      <ErrorNotice error={disburse.error} />
      {upstream && <Notice tone="warning">The payout was recorded; use “Retry sync” to update the claim.</Notice>}
    </div>
  );
}

function PayoutsPanel() {
  const [status, setStatus] = useState<PayoutStatus | "">("");
  const [page, setPage] = usePageState(status);
  const q = useQuery({
    queryKey: ["payouts", "admin", { status, page }],
    queryFn: () => api.billing.payouts({ status: status || undefined, page, page_size: PAGE_SIZE }),
  });
  return (
    <div className="space-y-4">
      <div className="max-w-xs">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as PayoutStatus | "")}>
          <option value="">All payouts</option>
          <option value="PENDING">Pending</option>
          <option value="PAID">Paid</option>
        </SelectField>
      </div>
      <Async query={q}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No payouts" />
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Payout", "Claim", "Amount", "Status", "Paid on", "Action"].map((h) => (
                        <th key={h} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((p) => (
                      <tr key={p.id} className={t.row}>
                        <td className={`${t.td} font-medium`}>{p.payout_number}</td>
                        <td className={t.td}>{displayNumber("CLM", p.claim_id)}</td>
                        <td className={t.td}>{formatInr(p.amount_inr)}</td>
                        <td className={t.td}>
                          {p.status === "PAID" && !p.claim_synced ? <Badge tone="amber">Paid · claim sync pending</Badge> : <StatusBadge value={p.status} />}
                        </td>
                        <td className={t.td}>{formatDateTime(p.paid_at)}</td>
                        <td className={t.td}>
                          <DisburseButton payout={p} />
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
    </div>
  );
}

function LedgerPanel() {
  const [account, setAccount] = useState<LedgerAccount | "">("");
  const [refType, setRefType] = useState<"INVOICE" | "PAYOUT" | "">("");
  const [page, setPage] = usePageState(`${account}|${refType}`);
  const q = useQuery({
    queryKey: ["ledger", { account, refType, page }],
    queryFn: () =>
      api.billing.ledger({ account: account || undefined, ref_type: refType || undefined, page, page_size: PAGE_SIZE }),
  });
  return (
    <div className="space-y-4">
      <div className="grid max-w-lg gap-4 sm:grid-cols-2">
        <SelectField label="Account" value={account} onChange={(e) => setAccount(e.target.value as LedgerAccount | "")}>
          <option value="">All accounts</option>
          {(["CASH", "PREMIUM_REVENUE", "CLAIMS_EXPENSE"] as const).map((a) => (
            <option key={a} value={a}>
              {humanize(a)}
            </option>
          ))}
        </SelectField>
        <SelectField label="Reference" value={refType} onChange={(e) => setRefType(e.target.value as "INVOICE" | "PAYOUT" | "")}>
          <option value="">All references</option>
          <option value="INVOICE">Invoice</option>
          <option value="PAYOUT">Payout</option>
        </SelectField>
      </div>
      <Async query={q}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No ledger entries yet" />
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["#", "Account", "Debit", "Credit", "Reference", "Posted"].map((h) => (
                        <th key={h} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((e) => (
                      <tr key={e.id} className={t.row}>
                        <td className={t.td}>{e.seq}</td>
                        <td className={t.td}>{humanize(e.account)}</td>
                        <td className={t.td}>{e.direction === "DEBIT" ? formatInr(e.amount_inr) : ""}</td>
                        <td className={t.td}>{e.direction === "CREDIT" ? formatInr(e.amount_inr) : ""}</td>
                        <td className={t.td}>
                          {humanize(e.ref_type)} {displayNumber(e.ref_type === "INVOICE" ? "INV" : "PAY", e.ref_id)}
                        </td>
                        <td className={t.td}>{formatDateTime(e.created_at)}</td>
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
    </div>
  );
}

function SummaryPanel() {
  const q = useQuery({ queryKey: ["summary"], queryFn: api.billing.summary });
  return (
    <Async query={q}>
      {(s) => (
        <dl className="grid grid-cols-2 gap-4 lg:grid-cols-3">
          <StatCard label="Premiums collected" value={formatInr(s.premiums_collected_inr)} />
          <StatCard label="Claims paid" value={formatInr(s.claims_paid_inr)} />
          <StatCard label="Net position" value={formatInr(s.net_position_inr)} hint="Collected minus paid" />
          <StatCard label="Open invoices" value={formatInr(s.open_invoices_inr)} />
          <StatCard label="Pending payouts" value={formatInr(s.pending_payouts_inr)} />
        </dl>
      )}
    </Async>
  );
}

export function AdminBillingPage() {
  const [tab, setTab] = useState<Tab>("invoices");
  return (
    <>
      <PageHeader title="Billing" subtitle="Invoices, claim payouts, the double-entry ledger and the financial summary." />
      <Tabs
        label="Billing sections"
        active={tab}
        onChange={setTab}
        tabs={[
          { id: "invoices", label: "Invoices" },
          { id: "payouts", label: "Payouts" },
          { id: "ledger", label: "Ledger" },
          { id: "summary", label: "Summary" },
        ]}
      />
      {tab === "invoices" && <InvoicesPanel />}
      {tab === "payouts" && <PayoutsPanel />}
      {tab === "ledger" && <LedgerPanel />}
      {tab === "summary" && <SummaryPanel />}
    </>
  );
}
