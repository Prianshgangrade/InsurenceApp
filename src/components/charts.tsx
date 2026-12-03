// Small, dependency-free chart kit for the admin dashboard: a segmented bar (parts of a whole) and a horizontal bar
// list (comparison on one shared axis), both inside a card that can flip to a plain data table.
//
// Colour job (dataviz procedure) and validator verdicts (scripts/validate_palette.js, run 2026-12-02):
//   - product identity  AUTO #0284c7, HEALTH #e11d48, HOME #d97706   -> categorical, PASS (adjacent + all pairs,
//                                                                       worst CVD dE 9.4, normal 16.6, contrast >= 3:1)
//   - claim pipeline    #84b9f3 -> #338ced -> #1b64be -> #0e3d7e      -> ordinal (one hue, 4 lightness steps), PASS --ordinal
//   - money amounts     #257de0 (single hue, one shared axis)          -> PASS
//   - status colours    ACTIVE #0aac23, PENDING #fbb315, CANCELLED/REJECTED #dc3c3d, EXPIRED #8c8c8c
//       These are the product's reserved status colours, not a categorical palette: the validator FAILS them on the
//       categorical lightness-band/chroma checks (expected, it does not judge status colours). They are therefore never
//       the only cue: every status also has a glyph inside its swatch, a text label with the exact number, a percentage,
//       an inset outline for contrast against white, and the whole chart is available as a table.
//
// Accessibility: the drawn bars are decorative (aria-hidden); the text next to them (legend / value column) carries
// every number, so a screen reader gets the same data. Legend items are real buttons: hover or focus previews a
// segment, click pins it (also works on touch). "View as table" swaps the chart for a table of the same data.
import { type ReactNode, useId, useState } from "react";

export interface Datum {
  key: string;
  label: string;
  value: number;
  color: string;
  /** Formatted value for display (e.g. "₹90,000"); defaults to the raw number. */
  text?: string;
  /** Short glyph drawn inside the swatch, so colour is never the only cue. */
  glyph?: string;
  /** Tailwind text colour for the glyph (default white). */
  ink?: string;
  /** Optional icon shown before the label in bar lists. */
  icon?: ReactNode;
}

const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");
const shareOf = (value: number, total: number) => (total > 0 ? Math.round((value / total) * 100) : 0);

/** Hover/focus previews one mark; clicking pins it. Everything else dims while a mark is active. */
function useActiveMark() {
  const [hover, setHover] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  return {
    active: hover ?? pinned,
    pinned,
    bind: (key: string) => ({
      onMouseEnter: () => setHover(key),
      onMouseLeave: () => setHover(null),
      onFocus: () => setHover(key),
      onBlur: () => setHover(null),
    }),
    toggle: (key: string) => setPinned((p) => (p === key ? null : key)),
  };
}

// ---- card with chart <-> table switch --------------------------------------------------------------------------
export function ChartCard({
  title,
  subtitle,
  actions,
  data,
  valueHeader,
  labelHeader = "Category",
  showShare = false,
  emptyTitle,
  emptyText,
  children,
  className,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  /** The chart's data; also drives the table view and the empty state. */
  data: Datum[];
  valueHeader: string;
  labelHeader?: string;
  /** Add a "Share" column (only meaningful for parts of a whole). */
  showShare?: boolean;
  emptyTitle: string;
  emptyText: string;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  const [asTable, setAsTable] = useState(false);
  const total = data.reduce((sum, d) => sum + d.value, 0);
  const isEmpty = total === 0;

  return (
    <section aria-labelledby={headingId} className={cx("rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm", className)}>
      <header className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 id={headingId} className="text-base font-semibold text-slate-900">
            {title}
          </h3>
          {subtitle && <p className="text-xs text-slate-500">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-3 text-sm">
          {actions}
          {!isEmpty && (
            <button
              type="button"
              aria-label={`${title}: ${asTable ? "view as chart" : "view as table"}`}
              aria-pressed={asTable}
              onClick={() => setAsTable((v) => !v)}
              className="rounded-md px-2 py-1 text-xs font-medium text-teal-700 ring-1 ring-inset ring-slate-200 transition hover:bg-teal-50"
            >
              {asTable ? "View as chart" : "View as table"}
            </button>
          )}
        </div>
      </header>

      {isEmpty ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center">
          <p className="text-sm font-medium text-slate-800">{emptyTitle}</p>
          <p className="mt-1 text-sm text-slate-600">{emptyText}</p>
        </div>
      ) : asTable ? (
        <table className="w-full text-sm">
          <caption className="sr-only">{title}</caption>
          <thead>
            <tr className="border-b border-slate-200 text-xs uppercase tracking-wide text-slate-500">
              <th scope="col" className="py-2 text-left font-medium">
                {labelHeader}
              </th>
              <th scope="col" className="py-2 text-right font-medium">
                {valueHeader}
              </th>
              {showShare && (
                <th scope="col" className="py-2 text-right font-medium">
                  Share
                </th>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.map((d) => (
              <tr key={d.key}>
                <th scope="row" className="py-2 text-left font-normal text-slate-700">
                  {d.label}
                </th>
                <td className="py-2 text-right tabular-nums text-slate-900">{d.text ?? d.value}</td>
                {showShare && <td className="py-2 text-right tabular-nums text-slate-600">{shareOf(d.value, total)}%</td>}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        children
      )}
    </section>
  );
}

// ---- parts of a whole: one thin segmented bar + an interactive legend -----------------------------------------
export function SegmentedBar({ data, nouns }: { data: Datum[]; /** [singular, plural] of what is counted. */ nouns: [string, string] }) {
  const { active, pinned, bind, toggle } = useActiveMark();
  const total = data.reduce((sum, d) => sum + d.value, 0);
  const noun = (n: number) => (n === 1 ? nouns[0] : nouns[1]);
  const current = data.find((d) => d.key === active);

  return (
    <div>
      {/* Decorative: every number is also in the legend below. Zero-value parts are left out of the bar, not faked. */}
      <div aria-hidden="true" className="flex h-4 w-full gap-0.5 overflow-hidden rounded-full">
        {data
          .filter((d) => d.value > 0)
          .map((d) => (
            <div
              key={d.key}
              data-testid={`seg-${d.key}`}
              title={`${d.label}: ${d.value} ${noun(d.value)} (${shareOf(d.value, total)}%)`}
              {...bind(d.key)}
              style={{ flex: `${d.value} 1 0%`, backgroundColor: d.color }}
              className={cx("min-w-[6px] ring-1 ring-inset ring-black/10 transition-opacity", active && active !== d.key && "opacity-30")}
            />
          ))}
      </div>

      <p className="mt-2 min-h-5 text-sm text-slate-600" data-testid="chart-readout">
        {current ? (
          <>
            <span className="font-medium text-slate-900">{current.label}</span> · {current.value} {noun(current.value)} · {shareOf(current.value, total)}%
          </>
        ) : (
          <>
            {total} {noun(total)} in total
          </>
        )}
      </p>

      <ul className="mt-2 grid gap-1.5 sm:grid-cols-2">
        {data.map((d) => (
          <li key={d.key}>
            <button
              type="button"
              aria-pressed={pinned === d.key}
              onClick={() => toggle(d.key)}
              {...bind(d.key)}
              className={cx(
                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition hover:bg-slate-50",
                pinned === d.key && "bg-slate-100 ring-1 ring-inset ring-slate-300",
              )}
            >
              <span
                aria-hidden="true"
                style={{ backgroundColor: d.color }}
                className={cx("flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold leading-none ring-1 ring-inset ring-black/10", d.ink ?? "text-white")}
              >
                {d.glyph}
              </span>
              <span className="flex-1 text-slate-800">
                {d.label}: {d.text ?? d.value}
              </span>
              <span className="tabular-nums text-xs text-slate-500">{shareOf(d.value, total)}%</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- comparison on one shared axis: horizontal bars, value printed at the end ---------------------------------
export function BarList({ data, max }: { data: Datum[]; /** Axis maximum; defaults to the largest value. All bars share it. */ max?: number }) {
  const { active, bind } = useActiveMark();
  const top = Math.max(max ?? 0, ...data.map((d) => d.value), 1);

  return (
    <ul className="space-y-2.5">
      {data.map((d) => {
        const pct = (d.value / top) * 100;
        const shown = d.value > 0 ? Math.max(pct, 1.5) : 0; // a non-zero value always leaves a visible sliver
        return (
          <li
            key={d.key}
            title={`${d.label}: ${d.text ?? d.value}`}
            {...bind(d.key)}
            className={cx("flex items-center gap-3 text-sm transition-opacity", active && active !== d.key && "opacity-40")}
          >
            <span className="flex w-28 shrink-0 items-center gap-2 text-slate-700 sm:w-36">
              {d.icon}
              {d.label}
            </span>
            <span aria-hidden="true" className="relative h-3 flex-1 rounded-full bg-slate-100">
              <span
                data-testid={`bar-${d.key}`}
                style={{ width: `${shown}%`, backgroundColor: d.color }}
                className="absolute inset-y-0 left-0 rounded-full ring-1 ring-inset ring-black/5 transition-[width] duration-500"
              />
            </span>
            <span className="w-24 shrink-0 text-right font-medium tabular-nums text-slate-900 sm:w-28">{d.text ?? d.value}</span>
          </li>
        );
      })}
    </ul>
  );
}
