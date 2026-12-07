// Interactive pieces of the quote journey: step header, coverage slider + presets, deductible quick-picks and the
// sticky "Your cover" summary. Nothing here prices anything: the premium only ever comes from Underwriting.
import type { ReactNode } from "react";
import type { ProductType } from "../../api/types.ts";
import { PRODUCTS } from "../../domain/products.ts";
import { formatInr, parseRupees } from "../../lib/format.ts";
import { Card } from "../ui.tsx";
import { ProductBadge } from "../visual.tsx";

// ---- journey header ---------------------------------------------------------------------------------------------
export interface JourneyStep {
  label: string;
  done: boolean;
}

/** Numbered steps (Product -> About you -> Cover -> Details); a step shows a tick once its fields are valid.
 *  `label` names the list for assistive tech (the quote journey keeps "Quote steps"); the columns follow the step count. */
export function StepHeader({ steps, label = "Quote steps" }: { steps: JourneyStep[]; label?: string }) {
  return (
    <ol aria-label={label} className="mb-6 grid gap-2" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
      {steps.map((s, i) => (
        <li key={s.label} className="relative flex flex-col items-center text-center">
          {i < steps.length - 1 && (
            <span aria-hidden="true" className="absolute left-1/2 top-4 h-0.5 w-full bg-slate-200">
              <span className={`block h-full bg-teal-600 transition-all duration-500 ${s.done ? "w-full" : "w-0"}`} />
            </span>
          )}
          <span
            aria-hidden="true"
            className={`relative z-10 flex h-8 w-8 items-center justify-center rounded-full text-sm font-bold ring-4 ring-slate-50 transition ${
              s.done ? "bg-teal-600 text-white" : "bg-white text-slate-500 ring-offset-0 shadow-sm border border-slate-300"
            }`}
          >
            {s.done ? "✓" : i + 1}
          </span>
          <span className={`mt-1.5 text-xs font-medium sm:text-sm ${s.done ? "text-teal-800" : "text-slate-600"}`}>{s.label}</span>
          <span className="sr-only">{s.done ? "complete" : "to do"}</span>
        </li>
      ))}
    </ol>
  );
}

/** Card title with a numbered circle (the section badges of the journey). */
export function StepTitle({ n, done, children }: { n: number; done: boolean; children: ReactNode }) {
  return (
    <span className="flex items-center gap-2.5">
      <span
        aria-hidden="true"
        className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${done ? "bg-teal-600 text-white" : "bg-teal-50 text-teal-700"}`}
      >
        {done ? "✓" : n}
      </span>
      {children}
    </span>
  );
}

// ---- coverage slider + presets ----------------------------------------------------------------------------------
export const SLIDER_STEP = 10_000;
export const COVER_PRESETS: Record<ProductType, number[]> = {
  AUTO: [100_000, 500_000, 1_000_000, 2_500_000, 5_000_000],
  HEALTH: [300_000, 500_000, 1_000_000, 5_000_000, 10_000_000],
  HOME: [1_000_000, 2_500_000, 5_000_000, 10_000_000, 50_000_000],
};

export function isValidCover(product: ProductType, cover: number | null): cover is number {
  const p = PRODUCTS[product];
  return cover !== null && cover >= p.coverageMin && cover <= p.coverageMax;
}

export function CoverSlider({ product, value, onChange }: { product: ProductType; value: string; onChange: (v: string) => void }) {
  const meta = PRODUCTS[product];
  const parsed = parseRupees(value);
  const position = isValidCover(product, parsed) ? parsed : meta.coverageMin;
  return (
    <div>
      <input
        type="range"
        aria-label="Coverage amount slider"
        aria-valuetext={formatInr(position)}
        min={meta.coverageMin}
        max={meta.coverageMax}
        step={SLIDER_STEP}
        value={position}
        onChange={(e) => onChange(e.target.value)}
        className="h-2 w-full cursor-pointer accent-teal-700"
      />
      <div className="mt-1 flex justify-between text-xs text-slate-500">
        <span>{formatInr(meta.coverageMin)}</span>
        <span>{formatInr(meta.coverageMax)}</span>
      </div>
      <div role="group" aria-label="Popular cover amounts" className="mt-3 flex flex-wrap gap-2">
        {COVER_PRESETS[product].map((amount) => (
          <button
            key={amount}
            type="button"
            aria-pressed={parsed === amount}
            onClick={() => onChange(String(amount))}
            className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset transition ${
              parsed === amount ? "bg-teal-700 text-white ring-teal-700" : "bg-white text-slate-700 ring-slate-300 hover:bg-teal-50 hover:ring-teal-300"
            }`}
          >
            {formatInr(amount)}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---- deductible quick-picks ---------------------------------------------------------------------------------------
export const DEDUCTIBLE_PCTS = [0, 5, 10, 20] as const;

/** Whole-rupee deductible for a percentage of the cover (floor), e.g. 5% of 5,00,000 = 25,000. */
export const deductibleFor = (cover: number, pct: number) => Math.floor((cover * pct) / 100);

export function DeductibleChips({ cover, current, onPick }: { cover: number | null; current: string; onPick: (v: string) => void }) {
  const enabled = cover !== null;
  const now = parseRupees(current);
  return (
    <div role="group" aria-label="Deductible quick picks" className="flex flex-wrap gap-2">
      {DEDUCTIBLE_PCTS.map((pct) => {
        const amount = enabled ? deductibleFor(cover, pct) : 0;
        const pressed = enabled && now === amount;
        return (
          <button
            key={pct}
            type="button"
            disabled={!enabled}
            aria-pressed={pressed}
            onClick={() => onPick(String(amount))}
            className={`rounded-xl px-3 py-1.5 text-left text-xs font-semibold ring-1 ring-inset transition disabled:cursor-not-allowed disabled:opacity-50 ${
              pressed ? "bg-teal-700 text-white ring-teal-700" : "bg-white text-slate-700 ring-slate-300 enabled:hover:bg-teal-50 enabled:hover:ring-teal-300"
            }`}
          >
            <span className="block">{pct === 0 ? "No deductible" : `${pct}%`}</span>
            {enabled && pct > 0 && <span className={`block font-normal ${pressed ? "text-teal-100" : "text-slate-500"}`}>{formatInr(amount)}</span>}
          </button>
        );
      })}
    </div>
  );
}

// ---- sticky summary -------------------------------------------------------------------------------------------------
export function CoverSummary({ product, cover, deductible }: { product: ProductType; cover: number | null; deductible: number | null }) {
  const meta = PRODUCTS[product];
  return (
    <Card title="Your cover" className="lg:sticky lg:top-32">
      <div className="flex items-center gap-3">
        <ProductBadge type={product} />
        <div>
          <p className="font-display font-bold text-slate-900">{meta.label}</p>
          <p className="text-xs text-slate-500">{meta.tagline}</p>
        </div>
      </div>
      <dl className="mt-4 space-y-2 text-sm">
        <div className="flex justify-between gap-3">
          <dt className="text-slate-500">Cover</dt>
          <dd className="font-semibold text-slate-900">{cover === null ? "—" : formatInr(cover)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-slate-500">Deductible</dt>
          <dd className="font-semibold text-slate-900">{deductible === null ? "—" : formatInr(deductible)}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-slate-500">Quote validity</dt>
          <dd className="font-semibold text-slate-900">Valid for 24 hours</dd>
        </div>
      </dl>
      <p className="mt-4 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
        You'll see your exact premium on the next screen. It comes from our underwriting, never from an estimate.
      </p>
    </Card>
  );
}
