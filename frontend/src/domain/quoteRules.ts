// Client-side mirror of the quote validation rules in context/04 section 1.1. UX only: the server re-validates and
// its per-field `details` are shown too (mapServerIssues).
import type { FieldIssue, ProductType, QuoteInput, RiskAttributes } from "../api/types.ts";
import { formatInr, parseRupees } from "../lib/format.ts";
import { PRODUCTS } from "./products.ts";

export interface QuoteFormValues {
  product_type: ProductType;
  applicant_age: string;
  prior_claims_count: string;
  coverage_amount_inr: string;
  deductible_inr: string;
  /** keyed by risk attribute name; booleans are "true" | "false" | "" (not chosen yet) */
  risk: Record<string, string>;
}

export function emptyQuoteForm(product: ProductType): QuoteFormValues {
  return {
    product_type: product,
    applicant_age: "",
    prior_claims_count: "0",
    coverage_amount_inr: "",
    deductible_inr: "0",
    risk: {},
  };
}

export const DEDUCTIBLE_MAX_PCT = 20;

/** Largest allowed deductible for a coverage amount: floor(coverage * 20 / 100). */
export function maxDeductible(coverage: number): number {
  return Math.floor((coverage * DEDUCTIBLE_MAX_PCT) / 100);
}

function parseIntStrict(text: string): number | null {
  return /^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : null;
}

export type FormErrors = Record<string, string>;

/** Form-field key for a risk attribute error, e.g. "risk_attributes.bmi". */
export const riskKey = (key: string) => `risk_attributes.${key}`;

export function validateQuoteForm(values: QuoteFormValues): { errors: FormErrors; input: QuoteInput | null } {
  const errors: FormErrors = {};
  const product = PRODUCTS[values.product_type];

  const age = parseIntStrict(values.applicant_age);
  if (age === null || age < 18 || age > 99) errors.applicant_age = "Enter a whole number between 18 and 99.";

  const prior = parseIntStrict(values.prior_claims_count);
  if (prior === null || prior > 10) errors.prior_claims_count = "Enter a whole number between 0 and 10.";

  const coverage = parseRupees(values.coverage_amount_inr);
  if (coverage === null || coverage < product.coverageMin || coverage > product.coverageMax) {
    errors.coverage_amount_inr = `Enter a whole-rupee amount between ${formatInr(product.coverageMin)} and ${formatInr(product.coverageMax)}.`;
  }

  const deductible = parseRupees(values.deductible_inr);
  if (deductible === null) {
    errors.deductible_inr = "Enter a whole-rupee amount (0 or more).";
  } else if (coverage !== null && !errors.coverage_amount_inr && deductible > maxDeductible(coverage)) {
    errors.deductible_inr = `Deductible can be at most ${DEDUCTIBLE_MAX_PCT}% of coverage (${formatInr(maxDeductible(coverage))}).`;
  }

  const attrs: Record<string, number | boolean> = {};
  for (const field of product.riskFields) {
    const raw = (values.risk[field.key] ?? "").trim();
    const key = riskKey(field.key);
    if (field.kind === "bool") {
      if (raw === "true" || raw === "false") attrs[field.key] = raw === "true";
      else errors[key] = "Choose yes or no.";
      continue;
    }
    const pattern = field.kind === "int" ? /^\d{1,9}$/ : /^\d{1,3}(\.\d{1,2})?$/;
    const n = pattern.test(raw) ? Number(raw) : NaN;
    if (Number.isNaN(n) || n < (field.min ?? 0) || n > (field.max ?? Number.MAX_SAFE_INTEGER)) {
      errors[key] =
        field.kind === "int"
          ? `Enter a whole number between ${field.min} and ${field.max}.`
          : `Enter a number between ${field.min}.0 and ${field.max}.0.`;
    } else {
      attrs[field.key] = n;
    }
  }

  if (Object.keys(errors).length > 0 || age === null || prior === null || coverage === null || deductible === null) {
    return { errors, input: null };
  }
  return {
    errors,
    input: {
      product_type: values.product_type,
      applicant_age: age,
      prior_claims_count: prior,
      coverage_amount_inr: coverage,
      deductible_inr: deductible,
      risk_attributes: attrs as unknown as RiskAttributes,
    },
  };
}

const TOP_LEVEL = ["product_type", "applicant_age", "prior_claims_count", "coverage_amount_inr", "deductible_inr"];

/** Maps server `details[].field` (any nesting style) onto this form's field keys. Unknown fields -> "_form". */
export function mapServerIssues(details: FieldIssue[], product: ProductType): FormErrors {
  const riskKeys = PRODUCTS[product].riskFields.map((f) => f.key);
  const out: FormErrors = {};
  for (const { field, issue } of details) {
    const parts = field.split(/[./[\]]+/).filter(Boolean);
    const last = parts[parts.length - 1] ?? "";
    let key: string | undefined;
    if (riskKeys.includes(last)) key = riskKey(last);
    else if (TOP_LEVEL.includes(last)) key = last;
    else if (last === "risk_attributes") key = riskKey(riskKeys[0] ?? "");
    const target = key ?? "_form";
    out[target] = out[target] ? `${out[target]} ${issue}` : issue;
  }
  return out;
}
