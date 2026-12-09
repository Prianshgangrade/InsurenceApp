import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { isApiError } from "../api/client.ts";
import { api } from "../api/endpoints.ts";
import type { ClaimDraft, DraftField, PlanAdvice, ProductType } from "../api/types.ts";
import { PRODUCTS } from "../domain/products.ts";
import { formatDate, formatInr, humanize } from "../lib/format.ts";
import { redact } from "../lib/redact.ts";
import { Badge, Button, Card, ErrorNotice, Notice, TextAreaField } from "./ui.tsx";

/** A screened message comes back as 422 with a field issue on "message": show it on the field (02 section 11.1). */
function messageIssue(error: unknown): string | null {
  return isApiError(error) && error.status === 422 ? (error.details.find((d) => d.field === "message")?.issue ?? null) : null;
}

function PrivacyNote({ removed }: { removed: string[] }) {
  if (removed.length === 0) return null;
  return (
    <Notice tone="warning">
      For your privacy we removed personal details from your message: {removed.join(", ")}. Please don't share such details here.
    </Notice>
  );
}

// ---- claim filing helper (agent B, 04 section 10.8) -------------------------------------------------------------
const DRAFT_MIN = 10;
const DRAFT_MAX = 2000;
const FIELD_LABEL: Record<DraftField, string> = {
  policy: "Policy",
  claim_type: "Claim type",
  incident_date: "Incident date",
  claimed_amount_inr: "Amount claimed",
};

/** Describe what happened; the agent proposes values for the claim form. Nothing is filed: the client reviews the form. */
export function ClaimHelper({ policyId, onApply }: { policyId: string; onApply: (draft: ClaimDraft) => void }) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const draft = useMutation({
    mutationFn: (v: { message: string }) => api.agents.draftClaim(v.message, policyId || null),
    onSuccess: (d) => onApply(d),
  });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    const issue = trimmed.length < DRAFT_MIN || trimmed.length > DRAFT_MAX ? `Write ${DRAFT_MIN} to ${DRAFT_MAX} characters.` : null;
    setProblem(issue);
    if (issue) return;
    // Redacted in the browser first (04 section 6.8).
    draft.mutate({ message: redact(trimmed).text });
  }

  const d = draft.data;
  return (
    <Card title="Claim helper">
      <form onSubmit={onSubmit} noValidate className="space-y-3" aria-label="Claim helper">
        <p className="text-sm text-slate-600">
          Describe what happened in your own words and we'll fill in the form below for you to check. Nothing is filed until you submit.
        </p>
        <TextAreaField
          label="Tell us what happened"
          value={text}
          onChange={(e) => setText(e.target.value)}
          error={problem ?? messageIssue(draft.error) ?? undefined}
          placeholder="e.g. My car was hit while parked on 3 December, the repair estimate is ₹18,000."
        />
        <Button type="submit" variant="secondary" loading={draft.isPending}>
          Fill the form for me
        </Button>
        {draft.isError && !messageIssue(draft.error) && <ErrorNotice error={draft.error} title="The claim helper couldn't help just now" />}
      </form>
      {d && (
        <div className="mt-4 space-y-3" data-testid="claim-draft">
          <Notice tone="success">
            We filled in the form below
            {d.policy_number ? ` for ${d.policy_number}` : ""}
            {d.claim_type ? `, ${humanize(d.claim_type).toLowerCase()}` : ""}
            {d.incident_date ? `, ${formatDate(d.incident_date)}` : ""}
            {d.claimed_amount_inr !== null ? `, ${formatInr(d.claimed_amount_inr)}` : ""}. Please check every field before you continue.
          </Notice>
          {d.missing.length > 0 && (
            <p className="text-sm text-slate-700">
              Still to fill in: <span className="font-medium">{d.missing.map((f) => FIELD_LABEL[f]).join(", ")}</span>
            </p>
          )}
          {d.notes.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-slate-600">
              {d.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
          <PrivacyNote removed={d.pii_removed} />
        </div>
      )}
    </Card>
  );
}

// ---- plan advisor (agent A, 04 section 10.9) ---------------------------------------------------------------------
const ADVICE_MIN = 3;
const ADVICE_MAX = 1000;

export function PlanAdvisor({ productType }: { productType?: ProductType | null }) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const advise = useMutation({ mutationFn: (v: { message: string }) => api.agents.planAdvice(v.message, productType ?? null) });

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    const issue = trimmed.length < ADVICE_MIN || trimmed.length > ADVICE_MAX ? `Write ${ADVICE_MIN} to ${ADVICE_MAX} characters.` : null;
    setProblem(issue);
    if (issue) return;
    advise.mutate({ message: redact(trimmed).text });
  }

  const a = advise.data;
  return (
    <Card title="Plan advisor">
      <form onSubmit={onSubmit} noValidate className="space-y-3" aria-label="Plan advisor">
        <p className="text-sm text-slate-600">Tell us what you need in your own words and we'll suggest plans.</p>
        <TextAreaField
          label="What are you looking for?"
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          error={problem ?? messageIssue(advise.error) ?? undefined}
          placeholder="e.g. Health cover of 10 lakh for my family, budget around ₹15,000 a year."
        />
        <Button type="submit" variant="secondary" loading={advise.isPending}>
          Get advice
        </Button>
        {advise.isError && !messageIssue(advise.error) && <ErrorNotice error={advise.error} title="The plan advisor couldn't help just now" />}
      </form>
      {a && <AdviceView advice={a} />}
    </Card>
  );
}

function AdviceView({ advice }: { advice: PlanAdvice }) {
  const r = advice.requirements;
  const best = advice.recommendation?.best_plan_id ?? null;
  return (
    <div className="mt-4 space-y-3" data-testid="plan-advice">
      {r && (
        <p className="text-sm text-slate-700">
          We understood: <span className="font-medium">{PRODUCTS[r.product_type].label}</span>, cover {formatInr(r.desired_coverage_inr)}
          {r.max_annual_budget_inr !== undefined ? `, budget ${formatInr(r.max_annual_budget_inr)} a year` : ""}
          {r.priorities && r.priorities.length > 0 ? `, priorities: ${r.priorities.map(humanize).join(", ")}` : ""}.
        </p>
      )}
      <p className="whitespace-pre-line text-sm text-slate-800">{advice.explanation}</p>
      {advice.recommendation && advice.recommendation.recommendations.length > 0 && (
        <ul className="divide-y divide-slate-100 rounded-xl ring-1 ring-slate-200">
          {advice.recommendation.recommendations.slice(0, 3).map((rec) => (
            <li key={rec.plan.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <span>
                <span className="font-medium">{rec.plan.name}</span> {rec.plan.id === best && <Badge tone="green">Best fit</Badge>}
              </span>
              <span className="text-slate-600">{formatInr(rec.indicative_annual_premium_inr)} a year</span>
            </li>
          ))}
        </ul>
      )}
      {r && (
        <Link to={`/client/quotes/new?product=${r.product_type}&coverage=${r.desired_coverage_inr}`} className="text-sm font-medium text-indigo-700 underline">
          Get a quote
        </Link>
      )}
      <PrivacyNote removed={advice.pii_removed} />
    </div>
  );
}
