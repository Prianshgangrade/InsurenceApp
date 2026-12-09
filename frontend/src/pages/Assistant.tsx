import { type FormEvent, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { ProductType } from "../api/types.ts";
import { useUser } from "../auth/AuthContext.tsx";
import { AgentChat } from "../components/AgentChat.tsx";
import { QUESTION_MAX, QUESTION_MIN, useAsk, validateQuestion } from "../ask/AskContext.tsx";
import { AnswerView, Thinking } from "../components/AnswerView.tsx";
import { Button, Card, ErrorNotice, PageHeader, SelectField, Tabs, TextAreaField } from "../components/ui.tsx";
import { PRODUCT_ORDER, PRODUCTS } from "../domain/products.ts";

const EXAMPLES = [
  "How many days do I have to report an incident?",
  "Is a pre-existing condition covered under health insurance?",
  "How is the amount paid on a claim worked out?",
  "What happens if my payment succeeds but the policy isn't activated?",
];

type Mode = "documents" | "account";
const MODES: { id: Mode; label: string }[] = [
  { id: "documents", label: "Policy documents" },
  { id: "account", label: "My policies & claims" },
];

/**
 * CLIENT: two tabs. "Policy documents" (default) is the document assistant below; "My policies & claims"
 * (`?mode=account`) is the self-service agent (02 section 11). ADMIN sees the document assistant only.
 */
export function AssistantPage() {
  const user = useUser();
  const [params, setParams] = useSearchParams();
  if (user.role !== "CLIENT") return <DocumentAssistant />;
  const mode: Mode = params.get("mode") === "account" ? "account" : "documents";
  const onChange = (m: Mode) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (m === "account") next.set("mode", "account");
        else next.delete("mode");
        next.delete("q");
        return next;
      },
      { replace: true },
    );
  return (
    <>
      <Tabs label="Assistant" tabs={MODES} active={mode} onChange={onChange} />
      {mode === "account" ? (
        <>
          <PageHeader title="Assistant" subtitle="Ask about your own policies, claims, invoices and payouts. Answers come from your records." />
          <AgentChat />
        </>
      ) : (
        <DocumentAssistant />
      )}
    </>
  );
}

/**
 * The full conversation view. Questions asked from the header or dashboard bars appear here too (shared session
 * history), but those bars answer in place: nothing sends you here automatically. `?q=` still asks on load.
 */
function DocumentAssistant() {
  const { turns, pending, error, ask } = useAsk();
  const [question, setQuestion] = useState("");
  const [plan, setPlan] = useState<ProductType | "">("");
  const [problem, setProblem] = useState<string | null>(null);
  const [params] = useSearchParams();
  const autoAsked = useRef<string | null>(null);

  const initialQuestion = params.get("q");
  useEffect(() => {
    if (!initialQuestion || autoAsked.current === initialQuestion) return;
    autoAsked.current = initialQuestion;
    const issue = validateQuestion(initialQuestion);
    if (issue) {
      setQuestion(initialQuestion);
      setProblem(issue);
      return;
    }
    ask(initialQuestion, { source: "assistant" });
  }, [initialQuestion, ask]);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const issue = validateQuestion(question);
    setProblem(issue);
    if (issue) return;
    ask(question, { source: "assistant", plan: plan || null });
    setQuestion("");
  }
  const thinking = pending?.source === "assistant";

  return (
    <>
      <PageHeader title="Assistant" subtitle="Ask about your cover, claims and policy terms. Answers come only from our documents, with sources." />
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <form onSubmit={onSubmit} noValidate className="space-y-3">
            <Card>
              <TextAreaField
                label="Your question"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                error={problem ?? undefined}
                hint={`${QUESTION_MIN} to ${QUESTION_MAX} characters`}
                maxLength={QUESTION_MAX + 50}
              />
              <div className="mt-3 flex flex-wrap items-end gap-3">
                <div className="w-56">
                  <SelectField label="About" value={plan} onChange={(e) => setPlan(e.target.value as ProductType | "")}>
                    <option value="">All plans</option>
                    {PRODUCT_ORDER.map((p) => (
                      <option key={p} value={p}>
                        {PRODUCTS[p].label}
                      </option>
                    ))}
                  </SelectField>
                </div>
                <Button type="submit" loading={thinking}>
                  Ask
                </Button>
              </div>
            </Card>
            {pending?.source === "assistant" ? null : <ErrorNotice error={error} title="The assistant couldn't answer" />}
          </form>
          {thinking && (
            <Card>
              <p className="text-sm font-medium text-slate-500">You asked</p>
              <p className="mb-2 text-slate-900">{pending?.question}</p>
              <Thinking />
            </Card>
          )}
          {turns.map((t) => (
            <Card key={t.id} className="animate-slide-up">
              <p className="text-sm font-medium text-slate-500">You asked</p>
              <p className="mb-3 text-slate-900">{t.question}</p>
              <AnswerView turn={t} />
            </Card>
          ))}
        </div>
        <aside>
          <Card title="Try asking">
            <ul className="space-y-2">
              {EXAMPLES.map((ex) => (
                <li key={ex}>
                  <button type="button" onClick={() => setQuestion(ex)} className="text-left text-sm text-teal-700 hover:underline">
                    {ex}
                  </button>
                </li>
              ))}
            </ul>
          </Card>
        </aside>
      </div>
    </>
  );
}
