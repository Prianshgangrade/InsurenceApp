import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import type { Invoice, InvoiceStatus, Payment, PayoutStatus } from "../../api/types.ts";
import {
  Async,
  Badge,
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
  Tabs,
  TextField,
  tableClasses as t,
} from "../../components/ui.tsx";
import { displayNumber, formatDate, formatDateTime, formatInr, humanize } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

const TOKEN_RE = /^tok_[A-Za-z0-9_]+$/;
const INVOICE_STATUSES: InvoiceStatus[] = ["OPEN", "PAID", "VOID"];
const PAYOUT_STATUSES: PayoutStatus[] = ["PENDING", "PAID"];

export function InvoiceStatusBadge({ invoice }: { invoice: Invoice }) {
  if (invoice.status === "PAID" && !invoice.policy_synced) return <Badge tone="amber">Paid · activation pending</Badge>;
  return <StatusBadge value={invoice.status} />;
}

function ReceiptPanel({ invoice, payment, onClose }: { invoice: Invoice; payment?: Payment; onClose?: () => void }) {
  return (
    <Card
      title="Payment receipt"
      actions={
        <span className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={() => window.print()}>
            Print
          </Button>
          {onClose && (
            <Button variant="ghost" size="sm" onClick={onClose}>
              Close
            </Button>
          )}
        </span>
      }
    >
      <div aria-label="Receipt" role="region">
        <DescriptionList
          items={[
            { label: "Invoice", value: invoice.invoice_number },
            { label: "Policy", value: displayNumber("POL", invoice.policy_id) },
            { label: "Amount paid", value: <span className="font-semibold">{formatInr(invoice.amount_inr)}</span> },
            { label: "Paid on", value: formatDateTime(invoice.paid_at) },
            ...(payment
              ? [
                  { label: "Payment", value: displayNumber("PAY", payment.id) },
                  { label: "Payment status", value: <StatusBadge value={payment.status} /> },
                ]
              : []),
          ]}
        />
      </div>
    </Card>
  );
}

function PayPanel({ invoice, onClose }: { invoice: Invoice; onClose: () => void }) {
  const queryClient = useQueryClient();
  const retrying = invoice.status === "PAID" && !invoice.policy_synced;
  const [token, setToken] = useState("tok_visa_4242");
  const [tokenError, setTokenError] = useState<string>();

  const refresh = () =>
    Promise.all(
      ["invoices", "invoice", "policies", "policy", "notifications"].map((k) => queryClient.invalidateQueries({ queryKey: [k] })),
    );
  const pay = useMutation({
    mutationFn: () => api.billing.pay(invoice.id, token),
    onSuccess: refresh,
    // 502/504 means the payment was committed but activation failed: refresh so the row shows "activation pending".
    onError: () => void refresh(),
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!TOKEN_RE.test(token)) {
      setTokenError("Enter a card token like tok_visa_4242 (letters, digits and underscores after tok_).");
      return;
    }
    setTokenError(undefined);
    pay.mutate();
  }

  if (pay.isSuccess) {
    return (
      <div className="space-y-3">
        <Notice tone="success">Payment successful — your policy is now active.</Notice>
        <ReceiptPanel invoice={pay.data.invoice} payment={pay.data.payment} onClose={onClose} />
        <Link to={`/client/policies/${pay.data.invoice.policy_id}`} className="text-sm text-teal-700 hover:underline">
          View policy
        </Link>
      </div>
    );
  }

  const payError = pay.error;
  const upstream = isApiError(payError) && (payError.status === 502 || payError.status === 504);
  const declined = isApiError(payError) && payError.code === "PAYMENT_DECLINED";

  return (
    <Card title={`${retrying ? "Finish activation for" : "Pay"} ${invoice.invoice_number}`} actions={<Button variant="ghost" size="sm" onClick={onClose}>Close</Button>}>
      <form onSubmit={onSubmit} noValidate className="max-w-md space-y-4">
        {retrying && (
          <Notice tone="warning">
            Your payment was received but we couldn't activate the policy yet. Retry to complete it — you won't be charged
            again.
          </Notice>
        )}
        {upstream && (
          <Notice tone="warning">
            {payError.message} Your payment was received; press “Retry activation” to finish activating your policy.
          </Notice>
        )}
        {declined && <ErrorNotice error={pay.error} title="Payment declined" />}
        {pay.error && !upstream && !declined && <ErrorNotice error={pay.error} />}
        <TextField
          label="Card token"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          error={tokenError}
          hint="Simulated payment: any tok_… token succeeds; tok_declined is declined."
          autoComplete="off"
        />
        <Button type="submit" loading={pay.isPending}>
          {retrying || upstream ? "Retry activation" : `Pay ${formatInr(invoice.amount_inr)}`}
        </Button>
      </form>
    </Card>
  );
}

/** The pay form opens below a long invoice table and the receipt above it: scroll the panel into view when it
 * appears, or a click on Pay / Receipt looks like it did nothing. */
function BringIntoView({ children }: Readonly<{ children: ReactNode }>) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, []);
  return (
    <div ref={ref} className="scroll-mt-4">
      {children}
    </div>
  );
}

function InvoicesTab() {
  const [params, setParams] = useSearchParams();
  const receiptId = params.get("receipt");
  const [status, setStatus] = useState<InvoiceStatus | "">("");
  const [page, setPage] = usePageState(status);
  const [paying, setPaying] = useState<Invoice | null>(null);

  const invoices = useQuery({
    queryKey: ["invoices", "list", { status, page }],
    queryFn: () => api.billing.invoices({ status: status || undefined, page, page_size: PAGE_SIZE }),
  });
  const receipt = useQuery({
    queryKey: ["invoice", receiptId],
    queryFn: () => api.billing.invoice(receiptId as string),
    enabled: Boolean(receiptId),
  });
  const closeReceipt = () => {
    const next = new URLSearchParams(params);
    next.delete("receipt");
    setParams(next, { replace: true });
  };


  return (
    <div className="space-y-4">
      {receiptId && (
        <Async query={receipt}>
          {(inv) =>
            inv.status === "PAID" ? (
              <BringIntoView key={inv.id}>
                <ReceiptPanel invoice={inv} onClose={closeReceipt} />
              </BringIntoView>
            ) : (
              <Notice tone="info">No receipt yet — {inv.invoice_number} is {humanize(inv.status).toLowerCase()}.</Notice>
            )
          }
        </Async>
      )}
      <div className="max-w-xs">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as InvoiceStatus | "")}>
          <option value="">All invoices</option>
          {INVOICE_STATUSES.map((s) => (
            <option key={s} value={s}>
              {humanize(s)}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={invoices}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No invoices">Invoices appear when you buy a policy.</EmptyState>
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Invoice", "Policy", "Amount", "Due", "Status", ""].map((h, i) => (
                        <th key={`${h}-${i}`} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((inv) => (
                      <tr key={inv.id} className={t.row}>
                        <td className={`${t.td} font-medium`}>{inv.invoice_number}</td>
                        <td className={t.td}>
                          <Link to={`/client/policies/${inv.policy_id}`} className="text-teal-700 hover:underline">
                            {displayNumber("POL", inv.policy_id)}
                          </Link>
                        </td>
                        <td className={t.td}>{formatInr(inv.amount_inr)}</td>
                        <td className={t.td}>{formatDate(inv.due_date)}</td>
                        <td className={t.td}>
                          <InvoiceStatusBadge invoice={inv} />
                        </td>
                        <td className={`${t.td} text-right`}>
                          {inv.status === "OPEN" && (
                            <Button size="sm" onClick={() => setPaying(inv)} aria-label={`Pay ${inv.invoice_number}`}>
                              Pay
                            </Button>
                          )}
                          {inv.status === "PAID" && !inv.policy_synced && (
                            <Button size="sm" variant="secondary" onClick={() => setPaying(inv)} aria-label={`Retry activation for ${inv.invoice_number}`}>
                              Retry activation
                            </Button>
                          )}
                          {inv.status === "PAID" && inv.policy_synced && (
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => setParams({ receipt: inv.id }, { replace: true })}
                              aria-label={`Receipt for ${inv.invoice_number}`}
                            >
                              Receipt
                            </Button>
                          )}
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
      {paying && (
        <BringIntoView key={paying.id}>
          <PayPanel invoice={paying} onClose={() => setPaying(null)} />
        </BringIntoView>
      )}
    </div>
  );
}

function PayoutsTab() {
  const [status, setStatus] = useState<PayoutStatus | "">("");
  const [page, setPage] = usePageState(status);
  const payouts = useQuery({
    queryKey: ["payouts", "list", { status, page }],
    queryFn: () => api.billing.payouts({ status: status || undefined, page, page_size: PAGE_SIZE }),
  });
  return (
    <div className="space-y-4">
      <div className="max-w-xs">
        <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as PayoutStatus | "")}>
          <option value="">All payouts</option>
          {PAYOUT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {humanize(s)}
            </option>
          ))}
        </SelectField>
      </div>
      <Async query={payouts}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No payouts yet">When an approved claim is paid out, it shows up here.</EmptyState>
          ) : (
            <>
              <div className={t.wrap}>
                <table className={t.table}>
                  <thead>
                    <tr>
                      {["Payout", "Claim", "Amount", "Status", "Paid on"].map((h) => (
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
                        <td className={t.td}>
                          <Link to={`/client/claims/${p.claim_id}`} className="text-teal-700 hover:underline">
                            {displayNumber("CLM", p.claim_id)}
                          </Link>
                        </td>
                        <td className={t.td}>{formatInr(p.amount_inr)}</td>
                        <td className={t.td}>
                          <StatusBadge value={p.status} />
                        </td>
                        <td className={t.td}>{formatDateTime(p.paid_at)}</td>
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

type Tab = "invoices" | "payouts";
export function ClientBillingPage() {
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get("tab") === "payouts" ? "payouts" : "invoices";
  return (
    <>
      <PageHeader title="Billing" subtitle="Pay premiums, download receipts and track claim payouts." />
      <Tabs
        label="Billing sections"
        active={tab}
        onChange={(id) => setParams(id === "payouts" ? { tab: "payouts" } : {}, { replace: true })}
        tabs={[
          { id: "invoices", label: "Invoices" },
          { id: "payouts", label: "Payouts" },
        ]}
      />
      {tab === "invoices" ? <InvoicesTab /> : <PayoutsTab />}
    </>
  );
}
