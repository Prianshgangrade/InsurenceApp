// Plan catalog rules the UI needs (context/02 section 2.1, 04 section 7). The server re-validates everything; its
// per-field `details` are shown as well. Premiums here are INDICATIVE only: a quote is the real price.
import type { PlanInput, ProductType, Requirements } from "../api/types.ts";
import { formatInr, parseRupees } from "../lib/format.ts";
import { PRODUCTS } from "./products.ts";

/** The shared tag vocabulary (priorities in the finder, filters in the browser). */
export const PLAN_TAGS = [
  "budget",
  "comprehensive",
  "family",
  "premium",
  "senior-friendly",
  "young-drivers",
  "flood-cover",
  "theft-protection",
  "zero-depreciation",
  "cashless",
  "maternity",
  "critical-illness",
  "roadside-assist",
  "long-term",
] as const;

export const tagLabel = (tag: string) => tag.replace(/-/g, " ");
export const TAG_RE = /^[a-z0-9-]{2,24}$/;
export const MAX_PRIORITIES = 5;

/** (2 * coverage * rate_bps + 10000) // 20000: round half up, integers only (04 section 7). */
export function indicativePremium(coverage: number, rateBps: number): number {
  return Math.floor((2 * coverage * rateBps + 10000) / 20000);
}
export const formatRate = (bps: number) => `${(bps / 100).toFixed(2)}%`;

// ---- "Find my best plan" -----------------------------------------------------------------------------------
export interface RequirementsForm {
  product_type: ProductType;
  coverage: string;
  budget: string;
  priorities: string[];
}
export function validateRequirements(v: RequirementsForm): { errors: Record<string, string>; input: Requirements | null } {
  const errors: Record<string, string> = {};
  const product = PRODUCTS[v.product_type];
  const coverage = parseRupees(v.coverage);
  if (coverage === null || coverage < product.coverageMin || coverage > product.coverageMax) {
    errors.coverage = `Enter a whole-rupee amount between ${formatInr(product.coverageMin)} and ${formatInr(product.coverageMax)}.`;
  }
  let budget: number | null = null;
  if (v.budget.trim() !== "") {
    budget = parseRupees(v.budget);
    if (budget === null || budget < 1) errors.budget = "Enter your yearly budget in whole rupees, or leave it empty.";
  }
  if (v.priorities.length > MAX_PRIORITIES) errors.priorities = `Choose at most ${MAX_PRIORITIES} priorities.`;
  if (Object.keys(errors).length > 0 || coverage === null) return { errors, input: null };
  const input: Requirements = { product_type: v.product_type, desired_coverage_inr: coverage };
  if (budget !== null) input.max_annual_budget_inr = budget;
  if (v.priorities.length > 0) input.priorities = v.priorities;
  return { errors, input };
}

// ---- admin plan form ----------------------------------------------------------------------------------------
export interface PlanForm {
  product_type: ProductType;
  name: string;
  tagline: string;
  description: string;
  min_coverage: string;
  max_coverage: string;
  rate_bps: string;
  benefits: string; // one per line
  exclusions: string; // one per line
  tags: string; // comma or space separated
}
export const emptyPlanForm = (product: ProductType = "AUTO"): PlanForm => ({
  product_type: product,
  name: "",
  tagline: "",
  description: "",
  min_coverage: String(PRODUCTS[product].coverageMin),
  max_coverage: String(PRODUCTS[product].coverageMax),
  rate_bps: "",
  benefits: "",
  exclusions: "",
  tags: "",
});
export const toLines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
export const toTags = (text: string): string[] => [
  ...new Set(
    text
      .split(/[,\s]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  ),
];

export function validatePlanForm(v: PlanForm): { errors: Record<string, string>; input: PlanInput | null } {
  const errors: Record<string, string> = {};
  const product = PRODUCTS[v.product_type];
  const name = v.name.trim();
  if (name.length < 3 || name.length > 80) errors.name = "Give the plan a name of 3 to 80 characters.";
  if (v.tagline.trim().length > 120) errors.tagline = "Keep the tagline under 120 characters.";
  if (v.description.trim().length > 1000) errors.description = "Keep the description under 1000 characters.";
  const min = parseRupees(v.min_coverage);
  const max = parseRupees(v.max_coverage);
  const range = `${formatInr(product.coverageMin)} to ${formatInr(product.coverageMax)}`;
  if (min === null || min < product.coverageMin || min > product.coverageMax) {
    errors.min_coverage_inr = `Minimum cover must be a whole-rupee amount between ${range}.`;
  }
  if (max === null || max < product.coverageMin || max > product.coverageMax) {
    errors.max_coverage_inr = `Maximum cover must be a whole-rupee amount between ${range}.`;
  } else if (min !== null && !errors.min_coverage_inr && min >= max) {
    errors.max_coverage_inr = "Maximum cover must be higher than the minimum.";
  }
  const rate = /^\d{1,4}$/.test(v.rate_bps.trim()) ? Number(v.rate_bps.trim()) : NaN;
  if (Number.isNaN(rate) || rate < 10 || rate > 2000) errors.indicative_rate_bps = "Enter a rate of 10 to 2000 basis points (120 = 1.20% of cover a year).";
  const benefits = toLines(v.benefits);
  const exclusions = toLines(v.exclusions);
  for (const [key, list, label] of [
    ["benefits", benefits, "benefit"],
    ["exclusions", exclusions, "exclusion"],
  ] as const) {
    if (list.length > 12) errors[key] = `Add at most 12 ${label}s.`;
    else if (list.some((l) => l.length < 3 || l.length > 120)) errors[key] = `Each ${label} needs 3 to 120 characters.`;
  }
  const tags = toTags(v.tags);
  if (tags.length > 8) errors.tags = "Add at most 8 tags.";
  else if (tags.some((t) => !TAG_RE.test(t))) errors.tags = "Tags use lower-case letters, digits and hyphens (2 to 24 characters).";
  if (Object.keys(errors).length > 0 || min === null || max === null) return { errors, input: null };
  return {
    errors,
    input: {
      product_type: v.product_type,
      name,
      tagline: v.tagline.trim(),
      description: v.description.trim(),
      min_coverage_inr: min,
      max_coverage_inr: max,
      indicative_rate_bps: rate,
      benefits,
      exclusions,
      tags,
    },
  };
}
