import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { api } from "../../api/endpoints.ts";
import { Button, Card, EmptyState, ErrorNotice, LoadingBlock, Notice, PageHeader, SelectField, TextField, tableClasses as t } from "../../components/ui.tsx";
import { EMAIL_RE, PAN_RE, PHONE_RE } from "../../domain/profileRules.ts";
import { formatDateTime } from "../../lib/format.ts";

type By = "email" | "phone" | "pan";
const LABEL: Record<By, string> = { email: "Email", phone: "Mobile number", pan: "PAN" };

/** Normalised the same way the service does (04 section 8): trimmed + lower-case email, 10-digit phone, upper-case PAN. */
export function normalise(by: By, raw: string): string {
  const v = raw.trim();
  if (by === "email") return v.toLowerCase();
  if (by === "phone") return v.replace(/[\s-]/g, "").replace(/^(\+?91|0)(?=\d{10}$)/, "");
  return v.toUpperCase();
}
export function validateLookup(by: By, raw: string): string | null {
  const v = normalise(by, raw);
  if (by === "email") return EMAIL_RE.test(v) ? null : "Enter a full email address.";
  if (by === "phone") return PHONE_RE.test(v) ? null : "Enter a 10-digit mobile number.";
  return PAN_RE.test(v) ? null : "Enter a full PAN, like ABCDE1234F.";
}

export function AdminCustomersPage() {
  const [by, setBy] = useState<By>("email");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState<{ by: By; value: string } | null>(null);

  const result = useQuery({
    queryKey: ["customers", search],
    queryFn: () => api.profile.customers({ [search!.by]: search!.value }),
    enabled: search !== null,
    retry: false,
    staleTime: 0,
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const problem = validateLookup(by, text);
    setError(problem);
    if (!problem) setSearch({ by, value: normalise(by, text) });
  }

  return (
    <>
      <PageHeader title="Customers" subtitle="Look up a customer by exactly one identifier. Only masked details are ever shown." />
      <Card>
        <form role="search" onSubmit={onSubmit} noValidate className="grid gap-4 sm:grid-cols-[12rem_1fr_auto] sm:items-end">
          <SelectField label="Look up by" value={by} onChange={(e) => { setBy(e.target.value as By); setError(null); }}>
            {(Object.keys(LABEL) as By[]).map((k) => (
              <option key={k} value={k}>
                {LABEL[k]}
              </option>
            ))}
          </SelectField>
          <TextField label={LABEL[by]} value={text} onChange={(e) => setText(e.target.value)} error={error ?? undefined} autoComplete="off" />
          <Button type="submit">Look up</Button>
        </form>
      </Card>
      <div className="mt-6" aria-live="polite">
        {search === null ? null : result.isPending ? (
          <LoadingBlock />
        ) : result.isError ? (
          <ErrorNotice error={result.error} />
        ) : result.data.items.length === 0 ? (
          <EmptyState title="No customer found">Nothing matches that {LABEL[search.by].toLowerCase()}.</EmptyState>
        ) : (
          <>
            <div className={t.wrap}>
              <table className={t.table}>
                <thead>
                  <tr>
                    {["Customer", "Name", "Email", "Mobile", "Updated"].map((h) => (
                      <th key={h} scope="col" className={t.th}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.data.items.map((c) => (
                    <tr key={c.user_id} className={t.row}>
                      <td className={`${t.td} font-mono text-xs`}>{c.user_id.slice(0, 8)}</td>
                      <td className={t.td}>{c.full_name}</td>
                      <td className={t.td}>{c.email}</td>
                      <td className={t.td}>{c.phone}</td>
                      <td className={t.td}>{formatDateTime(c.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3">
              <Notice tone="info">Details are masked. Customers reveal their own full details; staff cannot.</Notice>
            </div>
          </>
        )}
      </div>
    </>
  );
}
