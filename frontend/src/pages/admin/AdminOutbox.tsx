import { useQuery } from "@tanstack/react-query";
import { api } from "../../api/endpoints.ts";
import { Async, EmptyState, PageHeader, Pagination } from "../../components/ui.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { PAGE_SIZE, usePageState } from "../../lib/hooks.ts";

/** ADMIN: the simulated emails the agents service wrote (GET /agents/outbox, newest first). */
export function AdminOutboxPage() {
  const [page, setPage] = usePageState("outbox");
  const list = useQuery({
    queryKey: ["agents", "outbox", { page }],
    queryFn: () => api.agents.outbox({ page, page_size: PAGE_SIZE }),
  });
  return (
    <>
      <PageHeader title="Outbox" subtitle="Emails the assistant would have sent to clients. Simulated: nothing leaves the system." />
      <Async query={list}>
        {(data) =>
          data.items.length === 0 ? (
            <EmptyState title="No emails yet">Updates the assistant emails to clients will appear here.</EmptyState>
          ) : (
            <>
              <ul className="space-y-3">
                {data.items.map((m) => (
                  <li key={m.id} data-testid="outbox-email" className="rounded-xl border border-slate-200 bg-white px-5 py-4 shadow-sm">
                    <p className="font-semibold text-slate-900">{m.subject}</p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      To <span title={m.to}>user {m.recipient_user_id}</span> · {formatDateTime(m.created_at)}
                    </p>
                    <pre className="mt-2 whitespace-pre-wrap font-sans text-sm text-slate-700">{m.body}</pre>
                  </li>
                ))}
              </ul>
              <Pagination page={data.page} pageSize={data.page_size} total={data.total} onPage={setPage} />
            </>
          )
        }
      </Async>
    </>
  );
}
