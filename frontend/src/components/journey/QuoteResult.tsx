// Visuals for the quote result page: risk gauge with tier ticks and the "what happens next" timeline.
import type { Quote } from "../../api/types.ts";

const SEGMENTS = [
  { tier: "LOW", label: "Low", width: 40, color: "bg-emerald-500" },
  { tier: "MEDIUM", label: "Medium", width: 20, color: "bg-amber-500" },
  { tier: "HIGH", label: "High", width: 20, color: "bg-orange-500" },
  { tier: "VERY_HIGH", label: "Very high", width: 20, color: "bg-red-600" },
] as const;

/** 0-100 gauge split at the tier boundaries (0-39, 40-59, 60-79, 80-100) with a marker at the score. */
export function RiskGauge({ score, tier }: { score: number; tier: Quote["risk_tier"] }) {
  return (
    <div>
      <div
        role="meter"
        aria-label="Risk score"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={score}
        className="relative flex h-3 gap-0.5 rounded-full"
      >
        {SEGMENTS.map((s) => (
          <div key={s.tier} style={{ width: `${s.width}%` }} className={`h-full first:rounded-l-full last:rounded-r-full ${s.color} ${s.tier === tier ? "opacity-100" : "opacity-30"}`} />
        ))}
        <span
          aria-hidden="true"
          className="absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-4 border-white bg-slate-900 shadow transition-all duration-700"
          style={{ left: `${Math.max(2, Math.min(98, score))}%` }}
        />
      </div>
      <div aria-hidden="true" className="mt-1.5 flex text-[11px] font-medium text-slate-500">
        {SEGMENTS.map((s) => (
          <span key={s.tier} style={{ width: `${s.width}%` }} className={s.tier === tier ? "font-bold text-slate-900" : ""}>
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}

const STEPS = [
  { title: "Buy the policy", text: "We raise your invoice straight away." },
  { title: "Pay the invoice", text: "Pay online from Billing; it's due within 14 days." },
  { title: "Your cover starts", text: "On the day you pay, for 365 days." },
];

/** Three-step timeline. `current` is the step the person is on (0 = buy), `done` how many are finished. */
export function NextSteps({ done }: { done: number }) {
  return (
    <ol aria-label="What happens next" className="space-y-4">
      {STEPS.map((s, i) => {
        const complete = i < done;
        const current = i === done;
        return (
          <li key={s.title} aria-current={current ? "step" : undefined} className="relative flex gap-3">
            {i < STEPS.length - 1 && <span aria-hidden="true" className={`absolute left-[13px] top-7 h-[calc(100%-4px)] w-0.5 ${complete ? "bg-teal-600" : "bg-slate-200"}`} />}
            <span
              aria-hidden="true"
              className={`relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                complete ? "bg-teal-600 text-white" : current ? "bg-teal-700 text-white ring-4 ring-teal-100" : "border border-slate-300 bg-white text-slate-500"
              }`}
            >
              {complete ? "✓" : i + 1}
            </span>
            <span>
              <span className="block text-sm font-semibold text-slate-900">{s.title}</span>
              <span className="block text-xs text-slate-600">{s.text}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
