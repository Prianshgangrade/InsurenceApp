import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api/endpoints.ts";
import type { AuditEvent, EntityType } from "../../api/types.ts";
import {
  Async,
  Badge,
  Button,
  Card,
  DescriptionList,
  EmptyState,
  PageHeader,
  Pagination,
  SelectField,
  TextField,
  tableClasses as t,
} from "../../components/ui.tsx";
import { formatDateTime, humanize, UUID_RE } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

const ENTITY_TYPES: EntityType[] = ["USER", "QUOTE", "POLICY", "CLAIM", "INVOICE", "PAYMENT", "PAYOUT", "PLAN"];
const EVENT_TYPE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const LIVE_INTERVAL_MS = 5000;

interface Filters {
  event_type: string;
  entity_type: EntityType | "";
  entity_id: string;
  actor_user_id: string;
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD
}
const EMPTY: Filters = { event_type: "", entity_type: "", entity_id: "", actor_user_id: "", from: "", to: "" };

export function validateAuditFilters(f: Filters): Record<string, string> {
  const e: Record<string, string> = {};
  if (f.event_type && !EVENT_TYPE_RE.test(f.event_type.trim())) e.event_type = "Use upper-case letters, digits and underscores (e.g. CLAIM_APPROVED).";
  if (f.entity_id && !UUID_RE.test(f.entity_id.trim().toLowerCase())) e.entity_id = "Enter a full id (UUID).";
  if (f.actor_user_id && !UUID_RE.test(f.actor_user_id.trim().toLowerCase())) e.actor_user_id = "Enter a full user id (UUID).";
  if (f.from && f.to && f.from > f.to) e.to = "The end date is before the start date.";
  return e;
}

function EventDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["audit", "event", id], queryFn: () => api.audit.get(id) });
  return (
    <Card title="Event details" actions={<Button variant="ghost" size="sm" onClick={onClose}>Close</Button>}>
      <Async query={q}>
        {(e: AuditEvent) => (
          <div className="space-y-4">
            <DescriptionList
              items={[
                { label: "Event", value: e.event_type },
                { label: "When", value: formatDateTime(e.created_at) },
                { label: "Actor", value: `${humanize(e.actor_role)}${e.actor_user_id ? ` · ${e.actor_user_id}` : ""}` },
                { label: "Entity", value: `${humanize(e.entity_type)}${e.entity_id ? ` · ${e.entity_id}` : ""}` },
                { label: "Request id", value: e.request_id ?? "—" },
                { label: "Summary", value: e.summary },
              ]}
            />
            <div>
              <p className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">Data</p>
              <pre aria-label="Event data" className="max-h-72 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100">
                {JSON.stringify(e.data, null, 2)}
              </pre>
            </div>
          </div>
        )}
      </Async>
    </Card>
  );
}

export function AdminAuditPage() {
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [live, setLive] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);

  const errors = validateAuditFilters(filters);
  const valid = Object.keys(errors).length === 0;
  const norm = {
    event_type: filters.event_type.trim() || undefined,
    entity_type: filters.entity_type || undefined,
    entity_id: filters.entity_id.trim().toLowerCase() || undefined,
    actor_user_id: filters.actor_user_id.trim().toLowerCase() || undefined,
    // `from`/`to` are inclusive ISODateTimes; whole UTC days.
    from: filters.from ? `${filters.from}T00:00:00.000Z` : undefined,
    to: filters.to ? `${filters.to}T23:59:59.999Z` : undefined,
  };
  const [page, setPage] = usePageState(JSON.stringify(norm));

  const q = useQuery({
    queryKey: ["audit", "list", { ...norm, page }],
    queryFn: () => api.audit.list({ ...norm, page, page_size: PAGE_SIZE }),
    enabled: valid,
    refetchInterval: live ? LIVE_INTERVAL_MS : false,
  });
  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));

  return (
    <>
      <PageHeader
        title="Audit trail"
        subtitle="Append-only record of everything that happens on the platform."
        actions={
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} className="h-4 w-4 rounded border-slate-300 text-teal-700" />
            Live updates
            {live && <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-emerald-500" />}
          </label>
        }
      />
      <Card className="mb-4">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <TextField label="Event type" placeholder="CLAIM_APPROVED" value={filters.event_type} onChange={(e) => set({ event_type: e.target.value.toUpperCase() })} error={errors.event_type} />
          <SelectField label="Entity type" value={filters.entity_type} onChange={(e) => set({ entity_type: e.target.value as EntityType | "" })}>
            <option value="">All entities</option>
            {ENTITY_TYPES.map((x) => (
              <option key={x} value={x}>
                {humanize(x)}
              </option>
            ))}
          </SelectField>
          <TextField label="Entity id" placeholder="UUID" value={filters.entity_id} onChange={(e) => set({ entity_id: e.target.value })} error={errors.entity_id} />
          <TextField label="Actor (user id)" placeholder="UUID" value={filters.actor_user_id} onChange={(e) => set({ actor_user_id: e.target.value })} error={errors.actor_user_id} />
          <TextField label="From" type="date" value={filters.from} onChange={(e) => set({ from: e.target.value })} />
          <TextField label="To" type="date" value={filters.to} onChange={(e) => set({ to: e.target.value })} error={errors.to} />
        </div>
        <div className="mt-3">
          <Button variant="ghost" size="sm" onClick={() => setFilters(EMPTY)}>
            Clear filters
          </Button>
        </div>
      </Card>

      {selected && (
        <div className="mb-4">
          <EventDetail id={selected} onClose={() => setSelected(null)} />
        </div>
      )}

      {valid && (
        <Async query={q}>
          {(data) =>
            data.items.length === 0 ? (
              <EmptyState title="No events match these filters" />
            ) : (
              <>
                <div className={t.wrap}>
                  <table className={t.table}>
                    <thead>
                      <tr>
                        {["When", "Event", "Summary", "Actor", "Entity", ""].map((h, i) => (
                          <th key={`${h}-${i}`} scope="col" className={t.th}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.items.map((e) => (
                        <tr key={e.id} className={t.row}>
                          <td className={`${t.td} whitespace-nowrap`}>{formatDateTime(e.created_at)}</td>
                          <td className={t.td}>
                            <Badge tone="blue">{e.event_type}</Badge>
                          </td>
                          <td className={t.td}>{e.summary}</td>
                          <td className={t.td}>
                            {humanize(e.actor_role)}
                            {e.actor_user_id && <span className="block font-mono text-xs text-slate-500">{e.actor_user_id.slice(0, 8)}</span>}
                          </td>
                          <td className={t.td}>
                            {humanize(e.entity_type)}
                            {e.entity_id && <span className="block font-mono text-xs text-slate-500">{e.entity_id.slice(0, 8)}</span>}
                          </td>
                          <td className={`${t.td} text-right`}>
                            <Button size="sm" variant="secondary" onClick={() => setSelected(e.id)} aria-label={`Details for ${e.event_type} ${e.summary}`}>
                              Details
                            </Button>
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
      )}
    </>
  );
}
