/** Time helpers: ISO-8601 UTC with milliseconds and Z; dates YYYY-MM-DD (UTC). */

export const toIso = (d: Date): string => d.toISOString();

export const utcDate = (d: Date): string => d.toISOString().slice(0, 10);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Strict calendar date check: YYYY-MM-DD and a real day (rejects 2026-02-30). */
export function isValidIsoDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** ISO-8601 date-time with an explicit UTC designator or offset (paid_at from Billing). */
export function isValidIsoDateTime(value: string): boolean {
  return DATETIME_RE.test(value) && isValidIsoDate(value.slice(0, 10)) && !Number.isNaN(Date.parse(value));
}
