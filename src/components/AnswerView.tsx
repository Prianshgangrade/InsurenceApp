import type { EscalationReason } from "../api/types.ts";
import type { Turn } from "../ask/AskContext.tsx";
import { Badge, Button, Notice } from "./ui.tsx";
import { useToast } from "./Toast.tsx";

export const ESCALATION_TEXT: Record<EscalationReason, string> = {
  LOW_CONFIDENCE: "I couldn't find a confident answer in the documents available to you.",
  NO_ALLOWED_CONTEXT: "There are no documents available for you to search yet.",
  CITATION_UNVERIFIED:
    "I couldn't put together a reliable answer from the documents. Try asking a full question, for example “How do I file a claim?”.",
};

/** The animated "working on it" indicator. */
export function Thinking({ question }: { question?: string }) {
  return (
    <div role="status" aria-live="polite" className="animate-fade-in py-2">
      <p className="thinking-dots mb-1" aria-hidden="true">
        <span />
        <span />
        <span />
      </p>
      <p className="text-sm text-slate-600">Reading our documents{question ? ` for “${question}”` : ""}…</p>
    </div>
  );
}

/** One answer: privacy notice, the answer or the escalation, confidence, sources and a copy button. */
export function AnswerView({ turn }: { turn: Turn }) {
  const { toast } = useToast();
  const { answer } = turn;
  const escalated = answer.status === "ESCALATED";

  async function copy() {
    try {
      await navigator.clipboard.writeText(answer.answer ?? "");
      toast("Answer copied to the clipboard");
    } catch {
      toast("Copying isn't available in this browser", "warning");
    }
  }

  return (
    <div className="animate-slide-up space-y-3">
      {answer.pii_removed.length > 0 && (
        <Notice tone="warning">
          For your privacy we removed personal details from your question before answering: {answer.pii_removed.join(", ")}. Please don't share such
          details with the assistant.
        </Notice>
      )}
      {escalated ? (
        <Notice tone="warning">
          <p className="font-semibold">Escalated to a claims officer</p>
          <p>{answer.escalation_reason ? ESCALATION_TEXT[answer.escalation_reason] : "No answer was generated."}</p>
          <p className="mt-1">Your question has been passed on and you'll get a notification. Confidence: {answer.confidence.toFixed(3)}.</p>
        </Notice>
      ) : (
        <>
          <div>
            <p className="mb-1 text-sm font-medium text-slate-500">Answer</p>
            <p data-testid="answer" className="whitespace-pre-wrap leading-relaxed text-slate-900">
              {answer.answer}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <Badge tone="green">Confidence {answer.confidence.toFixed(3)}</Badge>
            {answer.generator && <Badge>{answer.generator === "foundry" ? "Foundry" : "Extractive"}</Badge>}
            <Button size="sm" variant="ghost" onClick={() => void copy()}>
              Copy answer
            </Button>
          </div>
          <div>
            <p className="mb-1 text-sm font-medium text-slate-500">Sources</p>
            <ul aria-label="Sources" className="space-y-1">
              {answer.citations.map((c) => (
                <li key={c.chunk_id} className="rounded-lg bg-slate-50 px-3 py-2 text-sm">
                  <span className="font-medium text-slate-900">{c.title}</span>
                  <span className="ml-2 text-xs text-slate-500">v{c.version}</span>
                  <span className="block text-xs text-slate-600">{c.section}</span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
