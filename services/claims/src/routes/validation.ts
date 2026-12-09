/** Request schemas (02 §4) and zod -> VALIDATION_ERROR mapping. Inputs are strict: unknown fields -> 422. */

import { z } from "zod";
import { validationError } from "../errors.js";
import type { ErrorDetail } from "../errors.js";
import { CLAIM_STATUSES, CLAIM_TYPES } from "../domain/types.js";
import { isValidIsoDate, isValidIsoDateTime } from "../domain/time.js";

/** UUIDv4, lowercase, hyphenated (CLAUDE.md). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

const uuid = z.string().regex(UUID_RE, "must be a lowercase UUIDv4");
/** Whole rupees: a JSON integer (1500.5 and "1500" are rejected; no coercion). */
const rupees = z.number().int("must be an integer number of rupees");
const note = z.string().max(500, "must be at most 500 characters").optional();

export function createClaimSchema(todayUtc: string) {
  return z.strictObject({
    policy_id: uuid,
    claim_type: z.enum(CLAIM_TYPES),
    incident_date: z
      .string()
      .refine(isValidIsoDate, "must be a valid date YYYY-MM-DD")
      .refine((d) => d <= todayUtc, "must not be in the future (UTC)"),
    description: z.string().min(10, "must be 10..2000 characters").max(2000, "must be 10..2000 characters"),
    claimed_amount_inr: rupees.min(1, "must be an integer >= 1"),
    submission_id: uuid.nullable().optional(),
  });
}

export const reviewSchema = z.strictObject({ note });

/** POST /claims/{id}/assessment takes no fields (an empty body reads as {}). */
export const assessmentSchema = z.strictObject({});

/** 0 passes the schema on purpose: 1..max_payable is a business rule (422 APPROVED_AMOUNT_EXCEEDS_LIMIT, 04 §3.2). */
export const approveSchema = z.strictObject({
  approved_amount_inr: rupees.min(0, "must be an integer >= 0"),
  note,
});

export const rejectSchema = z.strictObject({
  reason: z
    .string()
    .max(500, "must be 10..500 characters")
    .refine((s) => s.trim().length >= 10, "must be 10..500 characters"),
});

export const markPaidSchema = z.strictObject({
  payout_id: uuid,
  paid_at: z.string().refine(isValidIsoDateTime, "must be an ISO-8601 date-time, e.g. 2026-12-01T10:15:30.123Z"),
});

/** POST /internal/claims/{id}/auto-approve (04 §3.4): the amount rule itself is a business check (422). */
export const autoApproveSchema = z.strictObject({
  approved_amount_inr: rupees.min(0, "must be an integer >= 0"),
  note: z.string().min(1, "must be 1..500 characters").max(500, "must be 1..500 characters"),
});

const positiveInt = (max?: number) =>
  z
    .string()
    .regex(/^[0-9]+$/, max ? `must be an integer 1..${max}` : "must be an integer >= 1")
    .transform(Number)
    .refine((n) => Number.isSafeInteger(n) && n >= 1 && (max === undefined || n <= max), max ? `must be an integer 1..${max}` : "must be an integer >= 1");

/** GET /claims query. Unknown params are ignored; repeated params (arrays) are invalid. */
export const listQuerySchema = z.object({
  page: positiveInt().default(1),
  page_size: positiveInt(100).default(20),
  status: z.enum(CLAIM_STATUSES).optional(),
  policy_id: uuid.optional(),
  owner_user_id: uuid.optional(),
});

/** GET /internal/claims query (call T). */
export const internalListQuerySchema = z.object({
  status: z.enum(CLAIM_STATUSES).optional(),
  owner_user_id: uuid.optional(),
  limit: positiveInt(200).default(100),
});

function valueAt(data: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = data;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[key];
  }
  return cur;
}

export function toDetails(error: z.ZodError, data: unknown): ErrorDetail[] {
  const out: ErrorDetail[] = [];
  for (const issue of error.issues) {
    const base = issue.path.map(String);
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) out.push({ field: [...base, key].join("."), issue: "unknown field" });
      continue;
    }
    const missing = issue.path.length > 0 && valueAt(data, issue.path) === undefined;
    out.push({ field: base.join(".") || "body", issue: missing ? "required" : issue.message });
  }
  return out;
}

/** Parses or throws 422 VALIDATION_ERROR with per-field details. */
export function parseOrThrow<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) throw validationError(toDetails(result.error, data));
  return result.data;
}
