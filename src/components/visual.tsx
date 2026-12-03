// Shared visual vocabulary of the product: product icons and badges, hero art, ring progress, section headings and an
// accordion. Everything is inline SVG/CSS (no image files), decorative parts are aria-hidden, and nothing here claims a
// number the platform does not have.
import { type ReactNode, useId, useState } from "react";
import type { ProductType } from "../api/types.ts";

/** Gradient accents per product, shared by tiles, badges, banners and rings. */
export const PRODUCT_ACCENT: Record<ProductType, { gradient: string; soft: string; text: string; ring: string; stroke: string }> = {
  AUTO: { gradient: "from-sky-500 to-cyan-600", soft: "bg-sky-50", text: "text-sky-700", ring: "ring-sky-200", stroke: "#0284c7" },
  HEALTH: { gradient: "from-rose-500 to-pink-600", soft: "bg-rose-50", text: "text-rose-700", ring: "ring-rose-200", stroke: "#e11d48" },
  HOME: { gradient: "from-amber-500 to-orange-600", soft: "bg-amber-50", text: "text-amber-700", ring: "ring-amber-200", stroke: "#d97706" },
};

/** Line icon for a product (car, heart, house). */
export function ProductIcon({ type, className = "h-6 w-6" }: { type: ProductType; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {type === "AUTO" && (
        <>
          <path d="M3.5 14.5 5.3 9a2 2 0 0 1 1.9-1.4h9.6A2 2 0 0 1 18.7 9l1.8 5.5" />
          <path d="M3 14.5h18v3.2a.8.8 0 0 1-.8.8H19v-1.5H5v1.5H3.8a.8.8 0 0 1-.8-.8z" />
          <circle cx="7.5" cy="12.4" r=".6" fill="currentColor" />
          <circle cx="16.5" cy="12.4" r=".6" fill="currentColor" />
        </>
      )}
      {type === "HEALTH" && (
        <>
          <path d="M12 20.2s-7.2-4.4-7.2-10.1A4.1 4.1 0 0 1 12 7.6a4.1 4.1 0 0 1 7.2 2.5c0 5.7-7.2 10.1-7.2 10.1z" />
          <path d="M12 10.3v4M10 12.3h4" />
        </>
      )}
      {type === "HOME" && (
        <>
          <path d="M4 11.2 12 4l8 7.2" />
          <path d="M5.8 10v8.2a.8.8 0 0 0 .8.8H9.5v-5h5v5h2.9a.8.8 0 0 0 .8-.8V10" />
        </>
      )}
    </svg>
  );
}

/** Rounded gradient square with the product icon: the product's "logo" everywhere. */
export function ProductBadge({ type, size = "md" }: { type: ProductType; size?: "sm" | "md" | "lg" }) {
  const dims = { sm: "h-9 w-9 rounded-xl", md: "h-12 w-12 rounded-2xl", lg: "h-16 w-16 rounded-3xl" }[size];
  return (
    <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center bg-gradient-to-br text-white shadow-md ${PRODUCT_ACCENT[type].gradient} ${dims}`}>
      <ProductIcon type={type} className={size === "lg" ? "h-8 w-8" : size === "sm" ? "h-5 w-5" : "h-6 w-6"} />
    </span>
  );
}

/** Small uppercase label above a heading. */
export function Eyebrow({ children, onDark = false }: { children: ReactNode; onDark?: boolean }) {
  return <p className={`text-xs font-semibold uppercase tracking-[0.14em] ${onDark ? "text-teal-200" : "text-teal-700"}`}>{children}</p>;
}

export function SectionHeading({ eyebrow, title, text, align = "left" }: { eyebrow?: string; title: string; text?: string; align?: "left" | "center" }) {
  return (
    <div className={align === "center" ? "mx-auto max-w-2xl text-center" : "max-w-2xl"}>
      {eyebrow && <Eyebrow>{eyebrow}</Eyebrow>}
      <h2 className="font-display mt-1 text-2xl font-extrabold tracking-tight text-slate-900 sm:text-3xl">{title}</h2>
      {text && <p className="mt-2 text-slate-600">{text}</p>}
    </div>
  );
}

/** Decorative hero illustration: a shield with a tick, a policy card and the three product badges floating around it. */
export function HeroArt({ className = "" }: { className?: string }) {
  const id = useId();
  return (
    <svg aria-hidden="true" viewBox="0 0 480 400" className={className} fill="none">
      <defs>
        <linearGradient id={`${id}-sh`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5eead4" />
          <stop offset="1" stopColor="#0f766e" />
        </linearGradient>
        <linearGradient id={`${id}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ffffff" stopOpacity=".22" />
          <stop offset="1" stopColor="#ffffff" stopOpacity=".05" />
        </linearGradient>
      </defs>
      <circle cx="250" cy="200" r="170" fill={`url(#${id}-bg)`} />
      <circle cx="250" cy="200" r="120" fill="#ffffff" fillOpacity=".08" />
      <path d="M250 82 340 116v76c0 62-38 108-90 128-52-20-90-66-90-128v-76z" fill={`url(#${id}-sh)`} stroke="#ccfbf1" strokeOpacity=".6" strokeWidth="2" />
      <path d="m214 202 28 28 48-56" stroke="#fff" strokeWidth="16" strokeLinecap="round" strokeLinejoin="round" />
      <g className="animate-fade-in">
        <rect x="52" y="248" width="150" height="86" rx="18" fill="#fff" fillOpacity=".95" />
        <rect x="68" y="266" width="64" height="9" rx="4.5" fill="#99f6e4" />
        <rect x="68" y="286" width="112" height="7" rx="3.5" fill="#cbd5e1" />
        <rect x="68" y="302" width="84" height="7" rx="3.5" fill="#e2e8f0" />
        <circle cx="178" cy="270" r="9" fill="#0f766e" />
      </g>
      <g>
        <circle cx="392" cy="106" r="30" fill="#0ea5e9" />
        <path d="M377 112l3-8a3 3 0 0 1 3-2h18a3 3 0 0 1 3 2l3 8M375 112h34v6h-34z" stroke="#fff" strokeWidth="3" strokeLinejoin="round" />
        <circle cx="86" cy="150" r="28" fill="#f43f5e" />
        <path d="M86 170s-14-9-14-20a7 7 0 0 1 14-4 7 7 0 0 1 14 4c0 11-14 20-14 20z" stroke="#fff" strokeWidth="3" strokeLinejoin="round" />
        <circle cx="408" cy="300" r="28" fill="#f59e0b" />
        <path d="M394 302l14-12 14 12v14h-9v-8h-10v8h-9z" stroke="#fff" strokeWidth="3" strokeLinejoin="round" />
      </g>
      <circle cx="120" cy="70" r="6" fill="#99f6e4" fillOpacity=".7" />
      <circle cx="430" cy="210" r="5" fill="#fff" fillOpacity=".5" />
      <circle cx="170" cy="360" r="5" fill="#99f6e4" fillOpacity=".6" />
    </svg>
  );
}

/** A circular progress ring with a value in the middle (e.g. days left on a policy). */
export function RingProgress({
  value,
  max,
  center,
  caption,
  size = 96,
  color = "#0f766e",
  label,
}: {
  value: number;
  max: number;
  center: ReactNode;
  caption?: string;
  size?: number;
  color?: string;
  label: string;
}) {
  const r = 40;
  const c = 2 * Math.PI * r;
  const pct = max <= 0 ? 0 : Math.max(0, Math.min(1, value / max));
  return (
    <div role="img" aria-label={label} className="relative inline-flex shrink-0 flex-col items-center" style={{ width: size }}>
      <svg viewBox="0 0 100 100" width={size} height={size} className="-rotate-90">
        <circle cx="50" cy="50" r={r} fill="none" stroke="#e2e8f0" strokeWidth="9" />
        <circle cx="50" cy="50" r={r} fill="none" stroke={color} strokeWidth="9" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - pct)} style={{ transition: "stroke-dashoffset 0.8s ease-out" }} />
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="font-display text-lg font-extrabold leading-none text-slate-900">{center}</span>
        {caption && <span className="mt-0.5 text-[10px] font-medium uppercase tracking-wide text-slate-500">{caption}</span>}
      </div>
    </div>
  );
}

/** Frequently-asked-questions accordion: one panel open at a time, keyboard and screen-reader friendly. */
export function Accordion({ items }: { items: { q: string; a: ReactNode }[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const id = useId();
  return (
    <div className="divide-y divide-slate-200 overflow-hidden rounded-2xl border border-slate-200 bg-white">
      {items.map((item, i) => {
        const isOpen = open === i;
        return (
          <div key={item.q}>
            <h3>
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={`${id}-${i}`}
                onClick={() => setOpen(isOpen ? null : i)}
                className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-base font-semibold text-slate-900 transition hover:bg-slate-50"
              >
                {item.q}
                <span aria-hidden="true" className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-teal-50 text-teal-700 transition-transform ${isOpen ? "rotate-45" : ""}`}>
                  +
                </span>
              </button>
            </h3>
            {isOpen && (
              <div id={`${id}-${i}`} role="region" className="animate-fade-in px-5 pb-5 text-slate-600">
                {item.a}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
