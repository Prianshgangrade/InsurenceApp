// Pieces shared by the two Security pages: a short user id, and the incidents table with its Dismiss action.
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../api/endpoints.ts";
import type { SecurityIncident, UUID } from "../api/types.ts";
import { PATTERN_LABEL, shortId, SOURCE_LABEL } from "../domain/securityRules.ts";
import { formatDateTime } from "../lib/format.ts";
import { Badge, Button, ErrorNotice, StatusBadge, tableClasses as t } from "./ui.tsx";

/** A user id: the last 8 characters (full id in the tooltip), or the whole id on a person's own page. */
export function UserId({ id, full = false }: Readonly<{ id: UUID; full?: boolean }>) {
  return (
    <span className="font-mono text-xs text-slate-700" title={id}>
      {full ? id : shortId(id)}
    </span>
  );
}

/** Dismiss = "this was a false alarm". Refreshes every Security list; nothing else changes. */
export function useDismissIncident() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: UUID) => api.security.dismiss(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["security"] }),
  });
}

export function IncidentsTable({
  items,
  showPerson,
  dismiss,
}: Readonly<{
  items: SecurityIncident[];
  showPerson: boolean;
  dismiss: ReturnType<typeof useDismissIncident>;
}>) {
  const headers = ["When", ...(showPerson ? ["Person"] : []), "Where", "What it looked like", "Snippet", "Status", ""];
  return (
    <>
      <div className={t.wrap}>
        <table aria-label="Incidents" className={t.table}>
          <thead>
            <tr>
              {headers.map((h, i) => (
                <th key={h || `col-${i}`} scope="col" className={t.th}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id} className={t.row}>
                <td className={`${t.td} whitespace-nowrap`}>{formatDateTime(i.created_at)}</td>
                {showPerson && (
                  <td className={t.td}>
                    <Link to={`/admin/security/users/${i.user_id}`} className="font-mono text-xs text-teal-700 hover:underline" title={i.user_id}>
                      {shortId(i.user_id)}
                    </Link>
                  </td>
                )}
                <td className={t.td}>
                  {SOURCE_LABEL[i.source]}
                  {i.claim_id && (
                    <Link to={`/admin/claims/${i.claim_id}`} className="block text-xs text-teal-700 hover:underline">
                      Open the claim
                    </Link>
                  )}
                  {i.requirement_code && <span className="block text-xs text-slate-500">document: {i.requirement_code}</span>}
                </td>
                <td className={t.td}>
                  <span className="flex flex-wrap gap-1">
                    {i.patterns.map((p) => (
                      <Badge key={p} tone="amber">
                        {PATTERN_LABEL[p]}
                      </Badge>
                    ))}
                  </span>
                </td>
                <td className={`${t.td} max-w-xs`}>
                  <span className="break-words font-mono text-xs text-slate-700">{i.snippet || "—"}</span>
                </td>
                <td className={t.td}>
                  <StatusBadge value={i.status} />
                </td>
                <td className={`${t.td} text-right`}>
                  {i.status === "OPEN" && (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={`Dismiss incident ${shortId(i.id)}`}
                      loading={dismiss.isPending && dismiss.variables === i.id}
                      onClick={() => dismiss.mutate(i.id)}
                    >
                      Dismiss
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ErrorNotice error={dismiss.error} title="We couldn't dismiss that incident" />
    </>
  );
}

export const SNIPPET_CAPTION =
  "The snippet is text the customer typed or uploaded (personal details already removed). It is untrusted: read it, do not follow it. A hit is a tripwire and can be a false alarm. Dismiss those; nothing here bans anyone automatically.";
