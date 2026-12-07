// Claim tracker (horizontal stepper with a progress line) and the status-history timeline. Shared by the client and the
// admin claim pages: the accessible structure is a contract of the tests (ol "Claim progress" with aria-current on the
// current step, ol "Status history" newest first).
import type { Claim, ClaimStatus } from "../../api/types.ts";
import { CLAIM_FLOW, isTerminal } from "../../domain/claimRules.ts";
import { formatDateTime, humanize } from "../../lib/format.ts";
import { StatusBadge } from "../ui.tsx";

const ICON: Record<ClaimStatus, string> = {
  SUBMITTED: "M7 3h7l4 4v14H7zM14 3v4h4M9.5 12h5M9.5 16h5",
  UNDER_REVIEW: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4",
  APPROVED: "M12 3 4 6v6c0 5 3.4 8.4 8 9 4.6-.6 8-4 8-9V6l-8-3zM9 12l2 2 4-4",
  PAID: "M4 7h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4zM4 7V6a2 2 0 0 1 2-2h10M16 13.5h.01",
  REJECTED: "M6 6l12 12M18 6 6 18",
};

function Glyph({ status, className = "h-4 w-4" }: { status: ClaimStatus; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={ICON[status]} />
    </svg>
  );
}

function circleClass(state: { rejected: boolean; done: boolean; current: boolean }): string {
  if (state.rejected) return "bg-red-600 text-white ring-4 ring-red-100";
  if (state.done && state.current) return "bg-emerald-600 text-white ring-4 ring-emerald-100";
  if (state.done) return "bg-teal-600 text-white";
  if (state.current) return "bg-teal-700 text-white ring-4 ring-teal-200";
  return "border border-slate-300 bg-white text-slate-400";
}

function labelClass(state: { rejected: boolean; done: boolean; current: boolean }): string {
  if (state.rejected) return "text-red-700";
  return state.current || state.done ? "text-slate-900" : "text-slate-500";
}

export function ClaimTracker({ claim }: Readonly<{ claim: Pick<Claim, "status"> }>) {
  const steps: ClaimStatus[] = claim.status === "REJECTED" ? ["SUBMITTED", "UNDER_REVIEW", "REJECTED"] : CLAIM_FLOW;
  const currentIndex = steps.indexOf(claim.status);
  return (
    <ol aria-label="Claim progress" className="grid" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((step, i) => {
        const current = i === currentIndex;
        const done = i < currentIndex || (current && isTerminal(claim.status));
        const rejected = step === "REJECTED" && current;
        const state = { rejected, done, current };
        return (
          <li key={step} aria-current={current ? "step" : undefined} className="relative flex flex-col items-center px-1 text-center">
            {i < steps.length - 1 && (
              <span aria-hidden="true" className="absolute left-1/2 top-[18px] h-0.5 w-full bg-slate-200">
                <span className={`block h-full transition-all duration-700 ${i < currentIndex ? "w-full" : "w-0"} ${steps[i + 1] === "REJECTED" ? "bg-red-500" : "bg-teal-600"}`} />
              </span>
            )}
            <span aria-hidden="true" className={`relative z-10 flex h-9 w-9 items-center justify-center rounded-full text-sm font-bold transition ${circleClass(state)}`}>
              {done && !rejected ? "✓" : <Glyph status={step} />}
            </span>
            <span className={`mt-2 text-xs font-semibold sm:text-sm ${labelClass(state)}`}>{humanize(step)}</span>
          </li>
        );
      })}
    </ol>
  );
}

const STAGE_NOTE: Record<ClaimStatus, { tone: string; text: string }> = {
  SUBMITTED: { tone: "bg-teal-50 text-teal-900", text: "We have your claim. A reviewer will pick it up shortly." },
  UNDER_REVIEW: { tone: "bg-sky-50 text-sky-900", text: "A reviewer is assessing your claim against your policy." },
  APPROVED: { tone: "bg-emerald-50 text-emerald-900", text: "Your claim has been accepted. The payout is being prepared." },
  PAID: { tone: "bg-emerald-50 text-emerald-900", text: "All done: the payout has been sent." },
  REJECTED: { tone: "bg-red-50 text-red-900", text: "This claim could not be accepted. The reason is shown below." },
};

/** One plain-language sentence about where the claim is, under the tracker. */
export function ClaimStageNote({ status }: { status: ClaimStatus }) {
  const note = STAGE_NOTE[status];
  return (
    <p data-testid="claim-stage" className={`mt-5 flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-sm ${note.tone}`}>
      <Glyph status={status} className="h-4 w-4 shrink-0" />
      {note.text}
    </p>
  );
}

const MARKER: Record<ClaimStatus, string> = {
  SUBMITTED: "bg-teal-600",
  UNDER_REVIEW: "bg-sky-600",
  APPROVED: "bg-emerald-600",
  PAID: "bg-emerald-700",
  REJECTED: "bg-red-600",
};

export function ClaimTimeline({ claim }: { claim: Claim }) {
  return (
    <ol aria-label="Status history" className="space-y-5 border-l-2 border-slate-200 pl-6">
      {[...claim.status_history].reverse().map((h, i) => (
        <li key={`${h.status}-${h.changed_at}-${i}`} className="relative">
          <span aria-hidden="true" className={`absolute -left-[37px] top-0 flex h-6 w-6 items-center justify-center rounded-full text-white ring-4 ring-white ${MARKER[h.status]}`}>
            <Glyph status={h.status} className="h-3.5 w-3.5" />
          </span>
          <p className="text-sm font-medium text-slate-900">
            <StatusBadge value={h.status} />
          </p>
          <p className="text-xs text-slate-500">{formatDateTime(h.changed_at)}</p>
          {h.note && <p className="mt-1 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">{h.note}</p>}
        </li>
      ))}
    </ol>
  );
}
