import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { QUESTION_MIN, useAsk } from "../ask/AskContext.tsx";
import { AnswerView, Thinking } from "./AnswerView.tsx";
import { Button, ErrorNotice } from "./ui.tsx";

export const ASK_EXAMPLES = ["How do I file a claim?", "How long is a quote valid?", "What happens after I pay my premium?"];

/**
 * The "ask anything" bar. It never navigates: the answer appears right where you asked (a panel under the header bar,
 * a card under the dashboard bar). Personal details are removed in the browser before anything is sent (04 section 6.8).
 */
export function AskBar({ variant, onDark = false }: { variant: "header" | "hero"; onDark?: boolean }) {
  const { ask, pending } = useAsk();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hero = variant === "hero";

  // "/" or Ctrl/Cmd+K jumps to the header bar from anywhere.
  useEffect(() => {
    if (hero) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable);
      if ((e.key === "/" && !typing && !e.metaKey && !e.ctrlKey) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hero]);

  function submit(question: string) {
    const q = question.trim();
    if (q.length < QUESTION_MIN) {
      setError("Type at least 3 characters.");
      return;
    }
    setError(null);
    setText("");
    ask(q, { source: variant });
  }
  function onSubmit(e: FormEvent) {
    e.preventDefault();
    submit(text);
  }

  return (
    <div className="w-full">
      <form role="search" aria-label={hero ? "Ask the assistant" : "Ask a question"} onSubmit={onSubmit} className="flex gap-2">
        <div className="relative flex-1">
          <input
            ref={inputRef}
            aria-label={hero ? "Ask anything about your cover, claims or payments" : "Ask anything"}
            aria-invalid={error ? true : undefined}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={hero ? "Ask anything: how do I claim, what is covered, how do I pay…" : "Ask anything…"}
            className={`block w-full rounded-lg border-0 bg-white px-3 text-slate-900 shadow-sm ring-1 ring-inset ring-slate-300 transition placeholder:text-slate-400 focus:ring-2 focus:ring-inset focus:ring-teal-700 ${hero ? "py-3 pr-3 text-base" : "py-1.5 pr-8 text-sm"}`}
          />
          {!hero && (
            <kbd aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-slate-300 px-1.5 text-[10px] text-slate-500 sm:block">
              /
            </kbd>
          )}
        </div>
        <Button type="submit" size={hero ? "md" : "sm"} loading={pending?.source === variant}>
          Ask
        </Button>
      </form>
      {error && (
        <p role="alert" className="mt-1 text-xs font-medium text-red-700">
          {error}
        </p>
      )}
      {hero && (
        <p className={`mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs ${onDark ? "text-teal-100" : "text-slate-500"}`}>
          Try:
          {ASK_EXAMPLES.map((ex) => (
            <button key={ex} type="button" onClick={() => submit(ex)} className={`rounded px-1 transition ${onDark ? "text-white underline-offset-2 hover:underline" : "text-teal-700 hover:underline"}`}>
              {ex}
            </button>
          ))}
        </p>
      )}
    </div>
  );
}

/** Header bar + a panel that opens right under it with the answer (Esc or a click outside closes it). */
export function HeaderAsk() {
  const { turns, pending, error, lastSource, panelOpen, closePanel } = useAsk();
  const ref = useRef<HTMLDivElement>(null);
  const latest = turns.find((t) => t.source === "header");
  const open = panelOpen && lastSource === "header" && Boolean(pending || error || latest);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closePanel();
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closePanel();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open, closePanel]);

  return (
    <div ref={ref} className="relative w-full">
      <AskBar variant="header" />
      {open && (
        <div role="region" aria-label="Answer" className="animate-pop absolute left-0 top-full z-30 mt-2 max-h-[70vh] w-full overflow-auto rounded-xl border border-slate-200 bg-white p-4 shadow-xl sm:w-[34rem] sm:max-w-[90vw]">
          <div className="mb-2 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">You asked</p>
              <p className="truncate text-sm font-medium text-slate-900">{pending?.question ?? latest?.question}</p>
            </div>
            <Button size="sm" variant="ghost" aria-label="Close answer" onClick={closePanel}>
              ✕
            </Button>
          </div>
          {pending ? <Thinking /> : error ? <ErrorNotice error={error} title="The assistant couldn't answer" /> : latest && <AnswerView turn={latest} />}
          <div className="mt-3 border-t border-slate-100 pt-2 text-right">
            <Link to="/client/assistant" onClick={closePanel} className="text-sm text-teal-700 hover:underline">
              Continue in Assistant
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

/** Dashboard bar: the answer (and your recent questions) appear in a card right below it. */
export function HeroAsk() {
  const { turns, pending, error, lastSource, panelOpen, closePanel, ask } = useAsk();
  const latest = turns.find((t) => t.source === "hero");
  const showing = panelOpen && lastSource === "hero" && Boolean(pending || error || latest);
  const recent = useMemo(() => [...new Set(turns.map((t) => t.question))].slice(0, 4), [turns]);

  return (
    <div>
      <AskBar variant="hero" onDark />
      {recent.length > 0 && !showing && (
        <p className="mt-3 flex flex-wrap items-center gap-2 text-xs text-teal-100">
          Recent:
          {recent.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => ask(q, { source: "hero" })}
              className="max-w-[16rem] truncate rounded-full bg-white/10 px-3 py-1 text-white ring-1 ring-inset ring-white/25 transition hover:bg-white/20"
            >
              {q}
            </button>
          ))}
        </p>
      )}
      {showing && (
        <div role="region" aria-label="Answer" className="animate-slide-up mt-4 rounded-xl bg-white p-5 text-slate-900 shadow-lg">
          <div className="mb-2 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">You asked</p>
              <p className="text-sm font-medium">{pending?.question ?? latest?.question}</p>
            </div>
            <Button size="sm" variant="ghost" aria-label="Dismiss answer" onClick={closePanel}>
              Dismiss
            </Button>
          </div>
          {pending ? <Thinking /> : error ? <ErrorNotice error={error} title="The assistant couldn't answer" /> : latest && <AnswerView turn={latest} />}
          <div className="mt-3 border-t border-slate-100 pt-2 text-right">
            <Link to="/client/assistant" className="text-sm text-teal-700 hover:underline">
              Continue in Assistant
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
