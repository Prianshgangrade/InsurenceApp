import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/endpoints.ts";
import type { MemoryNote } from "../api/types.ts";
import { Button, Card, ErrorNotice } from "./ui.tsx";

const KIND_LABEL: Record<MemoryNote["kind"], string> = { PREFERENCE: "Preference", INTEREST: "Interest", CONTEXT: "About you" };

/**
 * What the assistant remembers about the client between chats (02 section 11, 04 section 10.14): short notes about
 * preferences and interests, never account details. The client can forget one note or all of them. Hidden when the
 * service has long-term memory switched off.
 */
export function MemoryPanel({ compact = false }: { compact?: boolean }) {
  const queryClient = useQueryClient();
  const notes = useQuery({ queryKey: ["agents", "memory"], queryFn: () => api.agents.memory() });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["agents", "memory"] });
  const forgetOne = useMutation({ mutationFn: (id: string) => api.agents.forgetNote(id), onSuccess: refresh });
  const forgetAll = useMutation({ mutationFn: () => api.agents.forgetAllNotes(), onSuccess: refresh });

  if (notes.isPending || notes.isError) return compact ? <p className="text-sm text-slate-600">Loading what I remember…</p> : null;
  if (!notes.data.enabled) return compact ? <p className="text-sm text-slate-600">Memory is switched off.</p> : null;
  const items = notes.data.items;
  const body = (
    <div data-testid="memory-panel" className="space-y-3">
        {items.length === 0 ? (
          <p className="text-sm text-slate-600">
            Nothing yet. After a few messages the assistant may note lasting preferences to help in later chats. It never keeps account details.
          </p>
        ) : (
          <ul className="space-y-2">
            {items.map((n) => (
              <li key={n.id} className="flex items-start justify-between gap-2 text-sm">
                <span>
                  <span className="mr-1 font-medium text-slate-500">{KIND_LABEL[n.kind]}:</span>
                  <span className="text-slate-900">{n.text}</span>
                </span>
                <Button type="button" variant="ghost" size="sm" aria-label={`Forget: ${n.text}`} loading={forgetOne.isPending && forgetOne.variables === n.id} onClick={() => forgetOne.mutate(n.id)}>
                  Forget
                </Button>
              </li>
            ))}
          </ul>
        )}
        {items.length > 1 && (
          <Button type="button" variant="secondary" size="sm" loading={forgetAll.isPending} onClick={() => forgetAll.mutate()}>
            Forget everything
          </Button>
        )}
        <ErrorNotice error={forgetOne.error ?? forgetAll.error} title="Couldn't forget that" />
    </div>
  );
  return compact ? (
    body
  ) : (
    <Card title="What the assistant remembers" className="mt-4">
      {body}
    </Card>
  );
}
