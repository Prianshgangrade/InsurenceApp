// One person: standing, their incidents, the ban / unban history, and the two admin actions (context/01 section 8,
// 02 section 10, 04 section 9). Nothing happens unless an ADMIN presses a button.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { isApiError } from "../../api/client.ts";
import { api } from "../../api/endpoints.ts";
import { IncidentsTable, SNIPPET_CAPTION, useDismissIncident, UserId } from "../../components/SecurityParts.tsx";
import { useToast } from "../../components/Toast.tsx";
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
  StatusBadge,
  TextAreaField,
  tableClasses as t,
} from "../../components/ui.tsx";
import {
  BAN_EFFECT,
  BAN_REASON_MAX,
  BAN_REASON_MIN,
  UNBAN_REASON_MAX,
  validateBanReason,
  validateUnbanReason,
} from "../../domain/securityRules.ts";
import { formatDateTime } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

type Mode = "ban" | "unban" | null;

export function AdminSecurityUserPage() {
  const { userId = "" } = useParams();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [mode, setMode] = useState<Mode>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string>();
  const [page, setPage] = usePageState(userId);
  const dismiss = useDismissIncident();

  const record = useQuery({ queryKey: ["security", "user", userId], queryFn: () => api.security.user(userId) });
  const incidents = useQuery({
    queryKey: ["security", "incidents", { user_id: userId, page }],
    queryFn: () => api.security.incidents({ user_id: userId, page, page_size: PAGE_SIZE }),
  });

  const refresh = () => Promise.all(["security", "audit"].map((k) => queryClient.invalidateQueries({ queryKey: [k] })));
  const close = () => {
    setMode(null);
    setReason("");
    setReasonError(undefined);
  };
  const ban = useMutation({
    mutationFn: () => api.security.ban(userId, reason.trim()),
    onSuccess: async () => {
      close();
      toast("This person is now banned.");
      await refresh();
    },
    // 409 = someone else already changed the standing: show the page as it is now.
    onError: (e) => isApiError(e) && e.status === 409 && void refresh(),
  });
  const unban = useMutation({
    mutationFn: () => api.security.unban(userId, reason.trim() || null),
    onSuccess: async () => {
      close();
      toast("This person can use the assistant and claims again.");
      await refresh();
    },
    onError: (e) => isApiError(e) && e.status === 409 && void refresh(),
  });

  function open(next: Mode) {
    ban.reset();
    unban.reset();
    setReason("");
    setReasonError(undefined);
    setMode(next);
  }

  return (
    <Async query={record} label="Loading person…">
      {({ standing, actions }) => (
        <>
          <PageHeader
            title="Person"
            subtitle={
              <>
                Everything we hold about this user id in the security register ·{" "}
                <Link to="/admin/security" className="text-teal-700 hover:underline">
                  Back to security
                </Link>
              </>
            }
            actions={<StatusBadge value={standing.status} />}
          />
          <div className="grid gap-6 lg:grid-cols-3">
            <div className="space-y-6 lg:col-span-2">
              <Card
                title="Standing"
                actions={
                  standing.status === "ACTIVE" ? (
                    <Button size="sm" variant="danger" onClick={() => open("ban")}>
                      Ban this person
                    </Button>
                  ) : (
                    <Button size="sm" variant="secondary" onClick={() => open("unban")}>
                      Unban this person
                    </Button>
                  )
                }
              >
                <DescriptionList
                  items={[
                    { label: "User id", value: <UserId id={standing.user_id} full /> },
                    { label: "Standing", value: <StatusBadge value={standing.status} /> },
                    { label: "Open incidents", value: standing.open_incident_count },
                    { label: "All incidents", value: standing.incident_count },
                    { label: "Last incident", value: standing.last_incident_at ? formatDateTime(standing.last_incident_at) : "—" },
                    ...(standing.status === "BANNED"
                      ? [
                          { label: "Banned since", value: standing.banned_at ? formatDateTime(standing.banned_at) : "—" },
                          { label: "Banned by", value: standing.banned_by_user_id ? <UserId id={standing.banned_by_user_id} /> : "—" },
                          { label: "Reason", value: standing.ban_reason ?? "—" },
                        ]
                      : []),
                  ]}
                />
                <div className="mt-4">
                  <Notice tone="info">{BAN_EFFECT}</Notice>
                </div>

                {mode === "ban" && (
                  <form
                    aria-label="Ban this person"
                    noValidate
                    className="mt-4 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const err = validateBanReason(reason);
                      setReasonError(err ?? undefined);
                      if (!err) ban.mutate();
                    }}
                  >
                    <TextAreaField
                      label="Reason for the ban"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      error={reasonError}
                      hint={`${BAN_REASON_MIN} to ${BAN_REASON_MAX} characters. Only admins see this.`}
                    />
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" variant="danger" loading={ban.isPending}>
                        Confirm ban
                      </Button>
                      <Button size="sm" variant="secondary" onClick={close}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}

                {mode === "unban" && (
                  <form
                    aria-label="Unban this person"
                    noValidate
                    className="mt-4 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const err = validateUnbanReason(reason);
                      setReasonError(err ?? undefined);
                      if (!err) unban.mutate();
                    }}
                  >
                    <TextAreaField
                      label="Reason (optional)"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      error={reasonError}
                      hint={`Up to ${UNBAN_REASON_MAX} characters. Only admins see this.`}
                    />
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" loading={unban.isPending}>
                        Confirm unban
                      </Button>
                      <Button size="sm" variant="secondary" onClick={close}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
                <ErrorNotice error={ban.error ?? unban.error} title="We couldn't change this person's standing" />
              </Card>

              <Card title="Incidents">
                <p className="mb-4 text-sm text-slate-600">{SNIPPET_CAPTION}</p>
                <Async query={incidents} label="Loading incidents…">
                  {(data) =>
                    data.items.length === 0 ? (
                      <EmptyState title="No incidents" />
                    ) : (
                      <>
                        <IncidentsTable items={data.items} showPerson={false} dismiss={dismiss} />
                        <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
                      </>
                    )
                  }
                </Async>
              </Card>
            </div>

            <Card title="Ban history">
              {actions.length === 0 ? (
                <p className="text-sm text-slate-600">This person has never been banned.</p>
              ) : (
                <div className={t.wrap}>
                  <table aria-label="Ban history" className={t.table}>
                    <thead>
                      <tr>
                        {["Action", "Reason", "By", "When"].map((h) => (
                          <th key={h} scope="col" className={t.th}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {actions.map((a) => (
                        <tr key={a.id} className={t.row}>
                          <td className={t.td}>
                            <Badge tone={a.action === "BAN" ? "red" : "green"}>{a.action === "BAN" ? "Ban" : "Unban"}</Badge>
                          </td>
                          <td className={t.td}>{a.reason ?? "—"}</td>
                          <td className={t.td}>
                            <UserId id={a.actor_user_id} />
                          </td>
                          <td className={`${t.td} whitespace-nowrap`}>{formatDateTime(a.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </div>
        </>
      )}
    </Async>
  );
}
