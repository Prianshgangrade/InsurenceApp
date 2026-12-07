// Presentation helpers. Money is whole INR rupees everywhere in the app; it is only formatted here, at the UI edge
// (CLAUDE.md): Intl en-IN, INR, no fraction digits -> "₹5,00,000".
const inrFormatter = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

export function formatInr(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return inrFormatter.format(value);
}

/** Parses what a person types into a rupee field ("5,00,000", "₹ 500000"). Whole rupees only, else null. */
export function parseRupees(text: string): number | null {
  const cleaned = text.replace(/[₹,\s]/g, "");
  if (!/^\d{1,15}$/.test(cleaned)) return null;
  return Number(cleaned);
}

/** Display numbers (POL-/CLM-/INV-/PAY- + first 8 hex of the id, uppercase) - same rule as the backend (CLAUDE.md). */
export function displayNumber(prefix: "POL" | "CLM" | "INV" | "PAY", id: string): string {
  return `${prefix}-${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

/** "UNDER_REVIEW" -> "Under review". */
export function humanize(value: string): string {
  const s = value.replace(/_/g, " ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** ISODate "2026-12-01" -> "1 Dec 2026" (calendar date, never shifted by the viewer's timezone). */
export function formatDate(isoDate: string | null | undefined): string {
  if (!isoDate) return "—";
  const d = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** ISODateTime -> "1 Dec 2026, 3:45 pm" in the viewer's timezone. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Today's UTC calendar date as YYYY-MM-DD (the API compares incident dates against UTC today). */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** "1d 02h 03m 04s" style countdown; null once expired. */
export function formatCountdown(ms: number): string | null {
  if (ms <= 0) return null;
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return d > 0 ? `${d}d ${pad(h)}h ${pad(m)}m` : `${pad(h)}h ${pad(m)}m ${pad(s)}s`;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
