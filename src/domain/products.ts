// Product catalog = context/04-domain-rules.md section 1.1 + 1.4. Static reference data used for form fields and
// client-side validation only; the Underwriting service stays the sole authority on scores and premiums.
import type { ProductType } from "../api/types.ts";

export type RiskFieldKind = "int" | "number" | "bool";
export interface RiskFieldDef {
  key: string;
  label: string;
  kind: RiskFieldKind;
  min?: number;
  max?: number;
  hint?: string;
}
export interface ProductMeta {
  type: ProductType;
  label: string;
  tagline: string;
  coverageMin: number;
  coverageMax: number;
  /** Annual premium as basis points of coverage before risk/deductible adjustments (04 section 1.4). */
  baseRateBps: number;
  riskFields: RiskFieldDef[];
}

export const PRODUCT_ORDER: ProductType[] = ["AUTO", "HEALTH", "HOME"];

export const PRODUCTS: Record<ProductType, ProductMeta> = {
  AUTO: {
    type: "AUTO",
    label: "Auto insurance",
    tagline: "Cover for your car against accidents, theft and damage.",
    coverageMin: 100_000,
    coverageMax: 5_000_000,
    baseRateBps: 120,
    riskFields: [
      { key: "vehicle_age_years", label: "Vehicle age (years)", kind: "int", min: 0, max: 30 },
      { key: "annual_mileage", label: "Annual mileage (km)", kind: "int", min: 0, max: 100_000 },
    ],
  },
  HEALTH: {
    type: "HEALTH",
    label: "Health insurance",
    tagline: "Hospitalisation and medical expense cover for you.",
    coverageMin: 300_000,
    coverageMax: 10_000_000,
    baseRateBps: 180,
    riskFields: [
      { key: "smoker", label: "Do you smoke?", kind: "bool" },
      { key: "bmi", label: "Body mass index (BMI)", kind: "number", min: 10, max: 60, hint: "10.0 to 60.0" },
    ],
  },
  HOME: {
    type: "HOME",
    label: "Home insurance",
    tagline: "Protect your property against damage and loss.",
    coverageMin: 1_000_000,
    coverageMax: 50_000_000,
    baseRateBps: 35,
    riskFields: [
      { key: "property_age_years", label: "Property age (years)", kind: "int", min: 0, max: 200 },
      { key: "flood_zone", label: "Is the property in a flood zone?", kind: "bool" },
    ],
  },
};

export function isProductType(value: unknown): value is ProductType {
  return value === "AUTO" || value === "HEALTH" || value === "HOME";
}
