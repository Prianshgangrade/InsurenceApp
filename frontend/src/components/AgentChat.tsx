import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { isApiError } from "../api/client.ts";
import { api } from "../api/endpoints.ts";
import type { AgentReference, AgentReply } from "../api/types.ts";
import { mergeKinds, redact } from "../lib/redact.ts";
import { MemoryPanel } from "./MemoryPanel.tsx";
import { Button, Card, ErrorNotice, Notice, TextAreaField } from "./ui.tsx";

export const MESSAGE_MIN = 1;
export const MESSAGE_MAX = 1000;

const EXAMPLES = ["When is my next premium due?", "What is the status of my claim?", "Which of my policies are active?", "Has my claim payout been made?"];

/** Where a referenced record lives for a CLIENT (02 section 11, AgentReference). */
export function referenceLink(ref: AgentReference): string {
  switch (ref.kind) {
    case "POLICY":
      return `/client/policies/${ref.id}`;
    case "CLAIM":
      return `/client/claims/${ref.id}`;
    case "INVOICE":
      return "/client/billing";
    case "PAYOUT":
      return "/client/billing?tab=payouts";
  }
}

interface AgentTurn {
  id: string;
  message: string;
  reply: AgentReply;
}

/**
 * The self-service agent (02 section 11): answers about the client's own policies, claims and payments. The
 * conversation id from the first reply is sent with every later message; "New conversation" drops it.
 */
export function AgentChat() {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [turns, setTurns] = useState<AgentTurn[]>([]);

  const send = useMutation({
    mutationFn: async (v: { text: string; kinds: string[] }) => {
      const reply = await api.agents.sendMessage(v.text, conversationId);
      return { ...reply, pii_removed: mergeKinds(v.kinds, reply.pii_removed) };
    },
    onSuccess: (reply, v) => {
      setConversationId(reply.conversation_id);
      setTurns((list) => [{ id: reply.message_id, message: v.text, reply }, ...list].slice(0, 30));
    },
  });

  // A screened message comes back as 422 with a field issue on "message": show it on the field, not as a crash.
  const fieldIssue =
    isApiError(send.error) && send.error.status === 422 ? (send.error.details.find((d) => d.field === "message")?.issue ?? null) : null;

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    const issue = trimmed.length < MESSAGE_MIN || trimmed.length > MESSAGE_MAX ? `Write ${MESSAGE_MIN} to ${MESSAGE_MAX} characters.` : null;
    setProblem(issue);
    if (issue) return;
    // Redacted in the browser first: raw personal details are never sent, shown or kept (04 section 6.8).
    const clean = redact(trimmed);
    send.mutate({ text: clean.text, kinds: clean.kinds });
    setText("");
  }

  function newConversation() {
    setConversationId(null);
    setTurns([]);
    send.reset();
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-4 lg:col-span-2">
        <form onSubmit={onSubmit} noValidate className="space-y-3">
          <Card>
            <TextAreaField
              label="Your message"
              value={text}
              onChange={(e) => setText(e.target.value)}
              error={problem ?? fieldIssue ?? undefined}
              hint="Ask about your own policies, claims, invoices and payouts."
              maxLength={MESSAGE_MAX + 50}
            />
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button type="submit" loading={send.isPending}>
                Send
              </Button>
              {conversationId && (
                <Button type="button" variant="secondary" onClick={newConversation}>
                  New conversation
                </Button>
              )}
            </div>
          </Card>
          {!fieldIssue && <ErrorNotice error={send.error} title="The assistant couldn't answer" />}
        </form>
        {send.isPending && (
          <Card>
            <p role="status" className="text-sm text-slate-600">
              Looking at your records…
            </p>
          </Card>
        )}
        {turns.map((t) => (
          <Card key={t.id} className="animate-slide-up">
            <p className="text-sm font-medium text-slate-500">You wrote</p>
            <p className="mb-3 text-slate-900">{t.message}</p>
            <AgentReplyView reply={t.reply} />
          </Card>
        ))}
      </div>
      <aside>
        <Card title="Try asking">
          <ul className="space-y-2">
            {EXAMPLES.map((ex) => (
              <li key={ex}>
                <button type="button" onClick={() => setText(ex)} className="text-left text-sm text-teal-700 hover:underline">
                  {ex}
                </button>
              </li>
            ))}
          </ul>
        </Card>
        <MemoryPanel />
      </aside>
    </div>
  );
}

export function AgentReplyView({ reply }: { reply: AgentReply }) {
  return (
    <div className="space-y-3">
      {reply.pii_removed.length > 0 && (
        <Notice tone="warning">
          For your privacy we removed personal details from your message before answering: {reply.pii_removed.join(", ")}. Please don't share such
          details with the assistant.
        </Notice>
      )}
      {reply.status === "CANNOT_HELP" ? (
        <Notice tone="warning">
          <p data-testid="agent-reply" className="whitespace-pre-wrap">
            {reply.reply}
          </p>
        </Notice>
      ) : (
        <div>
          <p className="mb-1 text-sm font-medium text-slate-500">Answer</p>
          <p data-testid="agent-reply" className="whitespace-pre-wrap leading-relaxed text-slate-900">
            {reply.reply}
          </p>
        </div>
      )}
      {reply.memories_used > 0 && (
        <p data-testid="memories-used" className="text-xs text-slate-500">
          Used {reply.memories_used} {reply.memories_used === 1 ? "note" : "notes"} from earlier chats to answer.
        </p>
      )}
      {reply.references.length > 0 && (
        <div>
          <p className="mb-1 text-sm font-medium text-slate-500">Records</p>
          <ul className="flex flex-wrap gap-2">
            {reply.references.map((r) => (
              <li key={`${r.kind}-${r.id}`}>
                <Link to={referenceLink(r)} className="rounded-md border border-teal-200 bg-teal-50 px-2 py-0.5 text-sm font-medium text-teal-800 hover:underline">
                  {r.number}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {reply.citations.length > 0 && (
        <div>
          <p className="mb-1 text-sm font-medium text-slate-500">Sources</p>
          <ul className="space-y-1 text-sm text-slate-700">
            {reply.citations.map((c) => (
              <li key={c.chunk_id}>
                {c.title} (v{c.version}) · {c.section}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
