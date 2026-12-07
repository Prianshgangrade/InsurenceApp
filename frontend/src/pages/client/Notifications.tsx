import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../api/endpoints.ts";
import type { Notification } from "../../api/types.ts";
import { Async, Badge, Button, EmptyState, ErrorNotice, PageHeader, Pagination } from "../../components/ui.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

/** Where a notification's entity lives for a CLIENT (only entities with client pages are linked). */
function entityLink(n: Notification): string | null {
  if (!n.entity_id) return null;
  switch (n.entity_type) {
    case "POLICY":
      return `/client/policies/${n.entity_id}`;
    case "CLAIM":
      return `/client/claims/${n.entity_id}`;
    case "QUOTE":
      return `/client/quotes/${n.entity_id}`;
    case "PAYMENT":
    case "INVOICE":
      return "/client/billing";
    case "PAYOUT":
      return "/client/billing?tab=payouts";
    default:
      return null;
  }
}

export function NotificationsPage() {
  const queryClient = useQueryClient();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [page, setPage] = usePageState(String(unreadOnly));
  const list = useQuery({
    queryKey: ["notifications", "list", { unreadOnly, page }],
    queryFn: () => api.notifications.list({ unread: unreadOnly ? true : undefined, page, page_size: PAGE_SIZE }),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["notifications"] });
  const markRead = useMutation({ mutationFn: (id: string) => api.notifications.markRead(id), onSuccess: refresh });
  const readAll = useMutation({ mutationFn: () => api.notifications.readAll(), onSuccess: refresh });

  return (
    <>
      <PageHeader
        title="Notifications"
        subtitle={list.data ? `${list.data.unread_count} unread` : undefined}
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
      <div className="mb-3 space-y-2">
        <ErrorNotice error={markRead.error} />
        <ErrorNotice error={readAll.error} />
      </div>
      <Async query={list}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title={unreadOnly ? "You're all caught up" : "No notifications yet"}>
              Updates on your policies, payments and claims will appear here.
            </EmptyState>
          ) : (
            <>
              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white shadow-sm">
                {data.items.map((n) => {
                  const link = entityLink(n);
                  return (
                    <li key={n.id} data-read={n.read} className={`flex items-start justify-between gap-4 px-5 py-4 ${n.read ? "" : "bg-teal-50/50"}`}>
                      <div>
                        <p className="flex items-center gap-2">
                          <span className={`text-sm ${n.read ? "text-slate-800" : "font-semibold text-slate-900"}`}>{n.title}</span>
                          {!n.read && <Badge tone="blue">New</Badge>}
                        </p>
                        <p className="mt-0.5 text-sm text-slate-600">{n.message}</p>
                        <p className="mt-1 text-xs text-slate-500">
                          {formatDateTime(n.created_at)}
                          {link && (
                            <>
                              {" · "}
                              <Link to={link} className="text-teal-700 hover:underline">
                                View
                              </Link>
                            </>
                          )}
                        </p>
                      </div>
                      {!n.read && (
                        <Button size="sm" variant="secondary" loading={markRead.isPending && markRead.variables === n.id} onClick={() => markRead.mutate(n.id)} aria-label={`Mark "${n.title}" as read`}>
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
    </>
  );
}
