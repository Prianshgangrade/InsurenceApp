// Prompt-injection incidents and the people behind them (context/01 section 8, 02 section 10, 04 section 9).
// A hit is only a record: nothing here is automatic, the admin dismisses false alarms or opens a person to ban them.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { IncidentStatus, StandingStatus } from "../../api/types.ts";
import { IncidentsTable, SNIPPET_CAPTION, useDismissIncident } from "../../components/SecurityParts.tsx";
import { Async, Card, EmptyState, PageHeader, Pagination, SelectField, StatusBadge, tableClasses as t } from "../../components/ui.tsx";
import { AnalystSuggestions } from "./AdminAgents.tsx";
import { shortId } from "../../domain/securityRules.ts";
import { formatDateTime } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

type IncidentFilter = IncidentStatus | "ALL";
type StandingFilter = StandingStatus | "ALL";

function Incidents() {
  const [status, setStatus] = useState<IncidentFilter>("OPEN");
  const [page, setPage] = usePageState(status);
  const dismiss = useDismissIncident();
  const q = useQuery({
    queryKey: ["security", "incidents", { status, page }],
    queryFn: () => api.security.incidents({ status: status === "ALL" ? undefined : status, page, page_size: PAGE_SIZE }),
  });
  return (
    <Card
      title="Incidents"
      actions={
        <div className="w-44">
          <SelectField label="Status" value={status} onChange={(e) => setStatus(e.target.value as IncidentFilter)}>
            <option value="OPEN">Open</option>
            <option value="DISMISSED">Dismissed</option>
            <option value="ALL">All</option>
          </SelectField>
        </div>
      }
    >
      <p className="mb-4 text-sm text-slate-600">{SNIPPET_CAPTION}</p>
      <Async query={q} label="Loading incidents…">
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title={status === "OPEN" ? "No open incidents" : "No incidents match this filter"} />
          ) : (
            <>
              <IncidentsTable items={data.items} showPerson dismiss={dismiss} />
              <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
            </>
          )
        }
      </Async>
    </Card>
  );
}

function People() {
  const [status, setStatus] = useState<StandingFilter>("ALL");
  const [page, setPage] = usePageState(status);
  const q = useQuery({
    queryKey: ["security", "users", { status, page }],
    queryFn: () => api.security.users({ status: status === "ALL" ? undefined : status, page, page_size: PAGE_SIZE }),
  });
  return (
    <Card
      title="People"
      actions={
        <div className="w-44">
          <SelectField label="Standing" value={status} onChange={(e) => setStatus(e.target.value as StandingFilter)}>
            <option value="ALL">All</option>
            <option value="ACTIVE">Active</option>
            <option value="BANNED">Banned</option>
          </SelectField>
        </div>
      }
    >
      <p className="mb-4 text-sm text-slate-600">Everyone with at least one incident, most open incidents first. Open a person to ban or unban them.</p>
      <Async query={q} label="Loading people…">
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="Nobody matches this filter" />
          ) : (
            <>
              <div className={t.wrap}>
                <table aria-label="People" className={t.table}>
                  <thead>
                    <tr>
                      {["Person", "Standing", "Open incidents", "All incidents", "Last incident"].map((h) => (
                        <th key={h} scope="col" className={t.th}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.items.map((u) => (
                      <tr key={u.user_id} className={t.row}>
                        <td className={t.td}>
                          <Link to={`/admin/security/users/${u.user_id}`} className="font-mono text-xs text-teal-700 hover:underline" title={u.user_id}>
                            {shortId(u.user_id)}
                          </Link>
                        </td>
                        <td className={t.td}>
                          <StatusBadge value={u.status} />
                        </td>
                        <td className={t.td}>{u.open_incident_count}</td>
                        <td className={t.td}>{u.incident_count}</td>
                        <td className={`${t.td} whitespace-nowrap`}>{u.last_incident_at ? formatDateTime(u.last_incident_at) : "—"}</td>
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
  );
}

export function AdminSecurityPage() {
  return (
    <>
      <PageHeader
        title="Security"
        subtitle="Inputs that tripped the prompt-injection screen, and the people behind them. You decide what happens: dismiss a false alarm, or open a person to ban them."
      />
      <div className="space-y-6">
        <AnalystSuggestions />
        <Incidents />
        <People />
      </div>
    </>
  );
}
