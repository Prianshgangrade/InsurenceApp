import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { AgentUpdate } from "../../api/types.ts";
import { Async, Badge, Button, Card, EmptyState, ErrorNotice, PageHeader, Pagination } from "../../components/ui.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

/** Where an update's record lives for a CLIENT. */
function updateLink(u: AgentUpdate): string | null {
  if (!u.entity_id) return null;
  switch (u.entity_type) {
    case "POLICY":
      return `/client/policies/${u.entity_id}`;
    case "CLAIM":
      return `/client/claims/${u.entity_id}`;
    case "INVOICE":
    case "PAYMENT":
      return "/client/billing";
  }
}

/** The switch for "email me these updates" (GET/PUT /agents/preferences). */
function EmailPreference() {
  const queryClient = useQueryClient();
  const prefs = useQuery({ queryKey: ["agents", "preferences"], queryFn: () => api.agents.preferences() });
  const save = useMutation({
    mutationFn: (on: boolean) => api.agents.setPreferences(on),
    onSuccess: (data) => queryClient.setQueryData(["agents", "preferences"], data),
  });
  const on = save.isPending && save.variables !== undefined ? save.variables : (prefs.data?.email_updates ?? true);
  return (
    <Card>
      <label className="flex items-center gap-3 text-sm text-slate-800">
        <input
          type="checkbox"
          role="switch"
          checked={on}
          disabled={!prefs.data || save.isPending}
          onChange={(e) => save.mutate(e.target.checked)}
          className="h-4 w-4 rounded border-slate-300 text-teal-700"
        />
        <span>
          <span className="font-medium">Email me these updates</span>
          <span className="block text-xs text-slate-500">Emails are simulated in this demo: nothing leaves the system.</span>
        </span>
      </label>
      <div className="mt-2">
        <ErrorNotice error={prefs.error ?? save.error} />
      </div>
    </Card>
  );
}

/** The self-service agent's updates about the client's policies, claims and payments (02 section 11). */
export function UpdatesPage() {
  const queryClient = useQueryClient();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [page, setPage] = usePageState(String(unreadOnly));
  const list = useQuery({
    queryKey: ["agents", "updates", { unreadOnly, page }],
    queryFn: () => api.agents.updates({ unread: unreadOnly ? true : undefined, page, page_size: PAGE_SIZE }),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["agents", "updates"] });
  const markRead = useMutation({ mutationFn: (id: string) => api.agents.markRead(id), onSuccess: refresh });
  const readAll = useMutation({ mutationFn: () => api.agents.readAll(), onSuccess: refresh });

  return (
    <>
      <PageHeader
        title="Updates"
        subtitle={list.data ? `${list.data.unread_count} unread` : "What your assistant noticed about your policies, claims and payments."}
        actions={
          <>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} className="h-4 w-4 rounded border-slate-300 text-teal-700" />
              Unread only
            </label>
            <Button variant="secondary" loading={readAll.isPending} disabled={!list.data || list.data.unread_count === 0} onClick={() => readAll.mutate()}>
              Mark all as read
            </Button>
          </>
        }
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-3 lg:col-span-2">
          <ErrorNotice error={markRead.error} />
          <ErrorNotice error={readAll.error} />
          <Async query={list}>
            {(data) =>
              data.items.length === 0 ? (
                <EmptyState title={unreadOnly ? "You're all caught up" : "No updates yet"}>
                  When something changes on your policies, claims or payments, your assistant will tell you here.
                </EmptyState>
              ) : (
                <>
                  <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white shadow-sm">
                    {data.items.map((u) => {
                      const link = updateLink(u);
                      return (
                        <li key={u.id} data-read={u.read} className={`flex items-start justify-between gap-4 px-5 py-4 ${u.read ? "" : "bg-teal-50/50"}`}>
                          <div className="min-w-0">
                            <p className="flex flex-wrap items-center gap-2">
                              <span className={`text-sm ${u.read ? "text-slate-800" : "font-semibold text-slate-900"}`}>{u.title}</span>
                              {!u.read && <Badge tone="blue">New</Badge>}
                              {u.email === "SIMULATED" && <Badge tone="slate">Emailed (simulated)</Badge>}
                            </p>
                            <p className="mt-1 whitespace-pre-wrap text-sm text-slate-700">{u.summary}</p>
                            {u.next_step && <p className="mt-1 text-sm text-slate-600">Next step: {u.next_step}</p>}
                            <p className="mt-1 text-xs text-slate-500">
                              {formatDateTime(u.created_at)}
                              {link && (
                                <>
                                  {" · "}
                                  <Link to={link} className="text-teal-700 hover:underline">
                                    {u.number ?? "View"}
                                  </Link>
                                </>
                              )}
                            </p>
                          </div>
                          {!u.read && (
                            <Button
                              size="sm"
                              variant="secondary"
                              loading={markRead.isPending && markRead.variables === u.id}
                              onClick={() => markRead.mutate(u.id)}
                              aria-label={`Mark "${u.title}" as read`}
                            >
                              Mark read
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
                </>
              )
            }
          </Async>
        </div>
        <aside>
          <EmailPreference />
        </aside>
      </div>
    </>
  );
}
