import { useMutation } from "@tanstack/react-query";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { api } from "../api/endpoints.ts";
import type { ProductType, RagAnswer } from "../api/types.ts";
import { mergeKinds, redact } from "../lib/redact.ts";

export const QUESTION_MIN = 3;
export const QUESTION_MAX = 500;
export function validateQuestion(text: string): string | null {
  const len = text.trim().length;
  if (len < QUESTION_MIN) return `Ask a question of at least ${QUESTION_MIN} characters.`;
  if (len > QUESTION_MAX) return `Keep the question under ${QUESTION_MAX} characters.`;
  return null;
}

/** Where a question was asked: each surface shows ITS OWN answer in place (nothing navigates away). */
export type AskSource = "header" | "hero" | "assistant";
export interface Turn {
  id: string;
  question: string; // already PII-redacted
  answer: RagAnswer;
  plan: ProductType | null;
  source: AskSource;
}
interface Vars {
  text: string;
  kinds: string[];
  plan: ProductType | null;
  source: AskSource;
}

interface AskValue {
  /** newest first; shared by every ask bar and the Assistant page for the whole session */
  turns: Turn[];
  pending: { question: string; source: AskSource } | null;
  error: unknown;
  lastSource: AskSource | null;
  panelOpen: boolean;
  ask: (question: string, opts?: { source?: AskSource; plan?: ProductType | null }) => void;
  closePanel: () => void;
}

const AskContext = createContext<AskValue | null>(null);

export function AskProvider({ children }: { children: ReactNode }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [lastSource, setLastSource] = useState<AskSource | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);

  // The question is redacted in the browser first: raw personal details are never sent, shown or kept (04 section 6.8).
  const mutation = useMutation({
    mutationFn: async (v: Vars) => {
      const answer = await api.rag.query(v.text, v.plan);
      return { ...answer, pii_removed: mergeKinds(v.kinds, answer.pii_removed) };
    },
    onSuccess: (answer, v) =>
      setTurns((list) => [{ id: answer.query_id, question: v.text, answer, plan: v.plan, source: v.source }, ...list].slice(0, 30)),
  });
  const { mutate } = mutation;

  const ask = useCallback<AskValue["ask"]>(
    (question, opts) => {
      const clean = redact(question.trim());
      const source = opts?.source ?? "assistant";
      setLastSource(source);
      setPanelOpen(true);
      mutate({ text: clean.text, kinds: clean.kinds, plan: opts?.plan ?? null, source });
    },
    [mutate],
  );
  const closePanel = useCallback(() => setPanelOpen(false), []);

  const value = useMemo<AskValue>(
    () => ({
      turns,
      pending: mutation.isPending && mutation.variables ? { question: mutation.variables.text, source: mutation.variables.source } : null,
      error: mutation.isError ? mutation.error : null,
      lastSource,
      panelOpen,
      ask,
      closePanel,
    }),
    [turns, mutation.isPending, mutation.variables, mutation.isError, mutation.error, lastSource, panelOpen, ask, closePanel],
  );
  return <AskContext.Provider value={value}>{children}</AskContext.Provider>;
}

export function useAsk(): AskValue {
  const ctx = useContext(AskContext);
  if (!ctx) throw new Error("useAsk must be used inside <AskProvider>");
  return ctx;
}
