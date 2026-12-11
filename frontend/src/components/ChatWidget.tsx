import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { isApiError } from "../api/client.ts";
import { api } from "../api/endpoints.ts";
import type { AgentReference, Citation } from "../api/types.ts";
import { useUser } from "../auth/AuthContext.tsx";
import { formatDateTime } from "../lib/format.ts";
import { mergeKinds, redact } from "../lib/redact.ts";
import { referenceLink } from "./AgentChat.tsx";
import { MemoryPanel } from "./MemoryPanel.tsx";
import { ErrorNotice } from "./ui.tsx";

const MESSAGE_MAX = 1000;
type View = "chat" | "history" | "memory";

interface Bubble {
  id: string;
  role: "user" | "agent";
  text: string;
  references: AgentReference[];
  citations: Citation[];
  note?: string;
}

const SUGGESTIONS: Record<"CLIENT" | "ADMIN", string[]> = {
  CLIENT: ["What is a deductible?", "How do I choose between two plans?", "When is my next premium due?", "What does the 50/30/20 rule mean?"],
  ADMIN: ["What does the policy wording say about late claims?", "Explain loss ratio in simple terms", "What is the difference between a premium and a deductible?"],
};

function Icon({ name }: { name: "chat" | "close" | "plus" | "clock" | "brain" }) {
  const paths: Record<string, string> = {
    chat: "M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z",
    close: "M6 6l12 12M18 6 6 18",
    plus: "M12 5v14M5 12h14",
    clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
    brain: "M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V5a2 2 0 0 0-3-1Zm6 0a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1V5a2 2 0 0 1 3-1Z",
  };
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}

/**
 * The chat assistant (04 section 10.15) as a floating widget on every page after login, for CLIENT and ADMIN: an
 * open conversation about insurance and finance with the shared memory (what it remembers can be forgotten here).
 * It stays mounted across page changes, so closing the panel keeps the conversation.
 */
export function ChatWidget() {
  const user = useUser();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("chat");
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const bottom = useRef<HTMLDivElement>(null);

  const send = useMutation({
    mutationFn: async (v: { text: string; kinds: string[] }) => {
      const reply = await api.agents.chatSend(v.text, conversationId);
      return { ...reply, pii_removed: mergeKinds(v.kinds, reply.pii_removed) };
    },
    onSuccess: (reply) => {
      setConversationId(reply.conversation_id);
      const notes: string[] = [];
      if (reply.pii_removed.length > 0) notes.push(`I removed personal details (${reply.pii_removed.join(", ")}) from your message. Please don't share such details here.`);
      if (reply.memories_used > 0) notes.push(`Used ${reply.memories_used} ${reply.memories_used === 1 ? "note" : "notes"} from earlier chats.`);
      setBubbles((list) => [...list, { id: reply.message_id, role: "agent", text: reply.reply, references: reply.references, citations: reply.citations, note: notes.join(" ") || undefined }]);
      void queryClient.invalidateQueries({ queryKey: ["agents", "chat", "conversations"] });
      void queryClient.invalidateQueries({ queryKey: ["agents", "memory"] });
    },
  });
  const history = useQuery({
    queryKey: ["agents", "chat", "conversations"],
    queryFn: () => api.agents.chatConversations({ page_size: 30 }),
    enabled: open && view === "history",
  });
  const openConversation = useMutation({
    mutationFn: (id: string) => api.agents.chatConversation(id),
    onSuccess: (c) => {
      setConversationId(c.id);
      setBubbles(c.messages.map((m) => ({ id: m.id, role: m.role, text: m.text, references: m.references, citations: m.citations })));
      setView("chat");
      send.reset();
    },
  });

  useEffect(() => {
    bottom.current?.scrollIntoView?.({ block: "end" });
  }, [bubbles, send.isPending, open, view]);

  const fieldIssue = isApiError(send.error) && send.error.status === 422 ? (send.error.details.find((d) => d.field === "message")?.issue ?? null) : null;

  function submit(e?: FormEvent) {
    e?.preventDefault();
    const trimmed = text.trim();
    const issue = trimmed.length < 1 || trimmed.length > MESSAGE_MAX ? `Write 1 to ${MESSAGE_MAX} characters.` : null;
    setProblem(issue);
    if (issue || send.isPending) return;
    // Redacted in the browser first: raw personal details are never sent or shown (04 section 6.8).
    const clean = redact(trimmed);
    setBubbles((list) => [...list, { id: `local-${list.length}-${Date.now()}`, role: "user", text: clean.text, references: [], citations: [] }]);
    send.mutate({ text: clean.text, kinds: clean.kinds });
    setText("");
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };
  function newChat() {
    setConversationId(null);
    setBubbles([]);
    setProblem(null);
    send.reset();
    setView("chat");
  }
  const role = user.role === "ADMIN" ? "ADMIN" : "CLIENT";

  if (!open) {
    return (
      <button
        type="button"
        data-testid="chat-launcher"
        aria-label="Open chat assistant"
        onClick={() => setOpen(true)}
        className="fixed bottom-5 right-5 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-teal-700 text-white shadow-lg transition hover:bg-teal-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2"
      >
        <Icon name="chat" />
      </button>
    );
  }
  const headerButton = "rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500";
  return (
    <section
      role="dialog"
      aria-label="Chat assistant"
      data-testid="chat-widget"
      className="fixed inset-0 z-40 flex flex-col bg-white shadow-2xl sm:inset-auto sm:bottom-5 sm:right-5 sm:h-[34rem] sm:max-h-[85vh] sm:w-96 sm:rounded-2xl sm:border sm:border-slate-200"
    >
      <header className="flex items-center gap-1 border-b border-slate-200 px-3 py-2">
        <h2 className="mr-auto text-sm font-semibold text-slate-900">{view === "history" ? "Past chats" : view === "memory" ? "What I remember" : "Chat assistant"}</h2>
        <button type="button" className={headerButton} aria-label="New chat" title="New chat" onClick={newChat}>
          <Icon name="plus" />
        </button>
        <button type="button" className={headerButton} aria-label="Past chats" title="Past chats" aria-pressed={view === "history"} onClick={() => setView(view === "history" ? "chat" : "history")}>
          <Icon name="clock" />
        </button>
        <button type="button" className={headerButton} aria-label="Memory" title="What I remember" aria-pressed={view === "memory"} onClick={() => setView(view === "memory" ? "chat" : "memory")}>
          <Icon name="brain" />
        </button>
        <button type="button" className={headerButton} aria-label="Close chat" title="Close" onClick={() => setOpen(false)}>
          <Icon name="close" />
        </button>
      </header>

      {view === "history" && (
        <div className="flex-1 overflow-y-auto p-3">
          {history.isPending && <p className="text-sm text-slate-600">Loading…</p>}
          <ErrorNotice error={history.error ?? openConversation.error} title="Couldn't load your chats" />
          {history.data && history.data.items.length === 0 && <p className="text-sm text-slate-600">No past chats yet.</p>}
          <ul className="space-y-1">
            {history.data?.items.map((c) => (
              <li key={c.id}>
                <button type="button" onClick={() => openConversation.mutate(c.id)} className="w-full rounded-lg px-3 py-2 text-left hover:bg-slate-50">
                  <span className="block truncate text-sm font-medium text-slate-900">{c.title}</span>
                  <span className="block text-xs text-slate-500">{formatDateTime(c.updated_at)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {view === "memory" && (
        <div className="flex-1 overflow-y-auto p-3">
          <p className="mb-3 text-xs text-slate-500">Short notes about your preferences that help in later chats. Never account details. You can forget any of them.</p>
          <MemoryPanel compact />
        </div>
      )}

      {view === "chat" && (
        <>
          <div className="flex-1 space-y-3 overflow-y-auto p-3" aria-live="polite">
            {bubbles.length === 0 && !send.isPending && (
              <div>
                <p className="mb-2 text-sm text-slate-700">Hi{user.full_name ? `, ${user.full_name.split(" ")[0]}` : ""}! Ask me anything about insurance or personal finance.</p>
                <ul className="flex flex-wrap gap-2">
                  {SUGGESTIONS[role].map((s) => (
                    <li key={s}>
                      <button type="button" onClick={() => setText(s)} className="rounded-full border border-teal-200 bg-teal-50 px-3 py-1 text-left text-xs text-teal-800 hover:bg-teal-100">
                        {s}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {bubbles.map((b) => (
              <div key={b.id} data-testid="chat-message" data-role={b.role} className={b.role === "user" ? "flex justify-end" : "flex justify-start"}>
                <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${b.role === "user" ? "bg-teal-700 text-white" : "bg-slate-100 text-slate-900"}`}>
                  <p className="whitespace-pre-wrap leading-relaxed">{b.text}</p>
                  {b.references.length > 0 && (
                    <ul className="mt-2 flex flex-wrap gap-1.5">
                      {b.references.map((r) => (
                        <li key={`${r.kind}-${r.id}`}>
                          <Link to={referenceLink(r)} className="rounded-md border border-teal-200 bg-white px-1.5 py-0.5 text-xs font-medium text-teal-800 hover:underline">
                            {r.number}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}
                  {b.citations.length > 0 && (
                    <ul className="mt-2 space-y-0.5 text-xs text-slate-600">
                      {b.citations.map((c) => (
                        <li key={c.chunk_id}>
                          {c.title} (v{c.version}) · {c.section}
                        </li>
                      ))}
                    </ul>
                  )}
                  {b.note && <p className="mt-1.5 text-xs text-slate-500">{b.note}</p>}
                </div>
              </div>
            ))}
            {send.isPending && (
              <p role="status" className="text-sm text-slate-500">
                Thinking…
              </p>
            )}
            {!fieldIssue && <ErrorNotice error={send.error} title="The assistant couldn't answer" />}
            <div ref={bottom} />
          </div>
          <form onSubmit={submit} noValidate className="border-t border-slate-200 p-3">
            <label htmlFor="chat-widget-input" className="sr-only">
              Message the chat assistant
            </label>
            <div className="flex items-end gap-2">
              <textarea
                id="chat-widget-input"
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={onKeyDown}
                maxLength={MESSAGE_MAX + 50}
                placeholder="Type your question…"
                className="min-h-[2.75rem] flex-1 resize-none rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-500/30"
              />
              <button
                type="submit"
                disabled={send.isPending}
                className="rounded-xl bg-teal-700 px-4 py-2 text-sm font-medium text-white hover:bg-teal-800 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2"
              >
                Send
              </button>
            </div>
            {(problem ?? fieldIssue) && (
              <p role="alert" className="mt-1 text-xs text-red-700">
                {problem ?? fieldIssue}
              </p>
            )}
            <p className="mt-1 text-[11px] text-slate-500">General information about insurance and finance, not personal advice.</p>
          </form>
        </>
      )}
    </section>
  );
}
