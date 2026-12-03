// Mirrors context/02-api-contracts.md section 0.1-6 exactly. Do not add fields that are not in the contract.

export type UUID = string;
export type ISODateTime = string;
export type ISODate = string;
/** Whole INR rupees (no paise, no floats). */
export type Rupees = number;

export type Role = "CLIENT" | "ADMIN";
export type ProductType = "AUTO" | "HEALTH" | "HOME";
export type RiskTier = "LOW" | "MEDIUM" | "HIGH" | "VERY_HIGH";

export interface Page<T> {
  items: T[];
  page: number;
  page_size: number;
  total: number;
}

export interface FieldIssue {
  field: string;
  issue: string;
}
export interface ApiErrorBody {
  error: { code: string; message: string; details?: FieldIssue[] };
}

// ---- Gateway & auth -----------------------------------------------------------------------------
export interface User {
  id: UUID;
  email: string;
  full_name: string;
  role: Role;
}
export interface LoginRequest {
  email: string;
  password: string;
}
export interface AuthToken {
  access_token: string;
  token_type: "Bearer";
  expires_in: 3600;
  user: User;
}
export type ServiceName = "gateway" | "policy" | "claims" | "underwriting" | "billing" | "notify";
export interface SystemHealth {
  status: "UP" | "DEGRADED";
  checked_at: ISODateTime;
  services: { name: ServiceName; port: number; status: "UP" | "DOWN"; latency_ms: number }[];
}

// ---- Policy ---------------------------------------------------------------------------------------
export interface RiskAttributesAuto {
  vehicle_age_years: number;
  annual_mileage: number;
}
export interface RiskAttributesHealth {
  smoker: boolean;
  bmi: number;
}
export interface RiskAttributesHome {
  property_age_years: number;
  flood_zone: boolean;
}
export type RiskAttributes = RiskAttributesAuto | RiskAttributesHealth | RiskAttributesHome;

export interface QuoteInput {
  product_type: ProductType;
  applicant_age: number;
  prior_claims_count: number;
  coverage_amount_inr: Rupees;
  deductible_inr: Rupees;
  risk_attributes: RiskAttributes;
}
export type QuoteStatus = "QUOTED" | "DECLINED" | "CONVERTED" | "EXPIRED";
export interface Quote extends QuoteInput {
  id: UUID;
  owner_user_id: UUID;
  status: QuoteStatus;
  assessment_id: UUID;
  risk_score: number;
  risk_tier: RiskTier;
  decision: "APPROVED" | "DECLINED";
  annual_premium_inr: Rupees | null;
  currency: "INR";
  expires_at: ISODateTime;
  created_at: ISODateTime;
}
export type PolicyStatus = "PENDING_PAYMENT" | "ACTIVE" | "CANCELLED" | "EXPIRED";
export interface Policy {
  id: UUID;
  policy_number: string;
  owner_user_id: UUID;
  quote_id: UUID;
  product_type: ProductType;
  status: PolicyStatus;
  coverage_amount_inr: Rupees;
  deductible_inr: Rupees;
  annual_premium_inr: Rupees;
  currency: "INR";
  risk_score: number;
  risk_tier: RiskTier;
  start_date: ISODate | null;
  end_date: ISODate | null;
  invoice_id: UUID;
  cancelled_at: ISODateTime | null;
  cancel_reason: string | null;
  created_at: ISODateTime;
  updated_at: ISODateTime;
}
export interface PolicyStats {
  total: number;
  by_status: Record<PolicyStatus, number>;
  by_product: Record<ProductType, number>;
  active_premium_total_inr: Rupees;
}

// ---- Underwriting ---------------------------------------------------------------------------------
export interface Assessment {
  id: UUID;
  requested_by_user_id: UUID;
  input: QuoteInput;
  risk_score: number;
  risk_tier: RiskTier;
  decision: "APPROVED" | "DECLINED";
  factors: { code: string; points: number }[];
  annual_premium_inr: Rupees | null;
  premium_breakdown: { base_rate_bps: number; tier_multiplier_bps: number; deductible_factor_bps: number } | null;
  created_at: ISODateTime;
}

// ---- Claims ---------------------------------------------------------------------------------------
export type ClaimStatus = "SUBMITTED" | "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "PAID";
export type ClaimType = "ACCIDENT" | "THEFT" | "DAMAGE" | "MEDICAL" | "OTHER";
export interface CreateClaimRequest {
  policy_id: UUID;
  claim_type: ClaimType;
  incident_date: ISODate;
  description: string;
  claimed_amount_inr: Rupees;
}
export interface Claim {
  id: UUID;
  claim_number: string;
  policy_id: UUID;
  owner_user_id: UUID;
  status: ClaimStatus;
  claim_type: ClaimType;
  incident_date: ISODate;
  description: string;
  claimed_amount_inr: Rupees;
  approved_amount_inr: Rupees | null;
  rejection_reason: string | null;
  reviewer_user_id: UUID | null;
  payout_id: UUID | null;
  policy_snapshot: { product_type: ProductType; coverage_amount_inr: Rupees; deductible_inr: Rupees };
  status_history: {
    status: ClaimStatus;
    changed_at: ISODateTime;
    changed_by_user_id: UUID | null;
    note: string | null;
  }[];
  created_at: ISODateTime;
  updated_at: ISODateTime;
}
export interface ClaimStats {
  total: number;
  by_status: Record<ClaimStatus, number>;
  total_claimed_inr: Rupees;
  total_approved_inr: Rupees;
  total_paid_inr: Rupees;
}

// ---- Billing --------------------------------------------------------------------------------------
export type InvoiceStatus = "OPEN" | "PAID" | "VOID";
export interface Invoice {
  id: UUID;
  invoice_number: string;
  policy_id: UUID;
  owner_user_id: UUID;
  amount_inr: Rupees;
  currency: "INR";
  status: InvoiceStatus;
  due_date: ISODate;
  paid_at: ISODateTime | null;
  policy_synced: boolean;
  created_at: ISODateTime;
}
export interface Payment {
  id: UUID;
  invoice_id: UUID;
  amount_inr: Rupees;
  status: "SUCCEEDED" | "FAILED";
  failure_code: string | null;
  created_at: ISODateTime;
}
export interface PayInvoiceRequest {
  payment_method: { type: "CARD"; token: string };
}
export interface PayInvoiceResponse {
  invoice: Invoice;
  payment: Payment;
}
export type PayoutStatus = "PENDING" | "PAID";
export interface Payout {
  id: UUID;
  payout_number: string;
  claim_id: UUID;
  policy_id: UUID;
  owner_user_id: UUID;
  amount_inr: Rupees;
  currency: "INR";
  status: PayoutStatus;
  paid_at: ISODateTime | null;
  claim_synced: boolean;
  created_at: ISODateTime;
}
export type LedgerAccount = "CASH" | "PREMIUM_REVENUE" | "CLAIMS_EXPENSE";
export interface LedgerEntry {
  id: UUID;
  seq: number;
  txn_id: UUID;
  account: LedgerAccount;
  direction: "DEBIT" | "CREDIT";
  amount_inr: Rupees;
  ref_type: "INVOICE" | "PAYOUT";
  ref_id: UUID;
  created_at: ISODateTime;
}
export interface BillingSummary {
  premiums_collected_inr: Rupees;
  claims_paid_inr: Rupees;
  pending_payouts_inr: Rupees;
  open_invoices_inr: Rupees;
  net_position_inr: number;
}

// ---- Notify & audit -------------------------------------------------------------------------------
export type EntityType = "USER" | "QUOTE" | "POLICY" | "CLAIM" | "INVOICE" | "PAYMENT" | "PAYOUT" | "PLAN";
export interface AuditEvent {
  id: UUID;
  event_type: string;
  actor_user_id: UUID | null;
  actor_role: "CLIENT" | "ADMIN" | "SYSTEM" | "ANONYMOUS";
  entity_type: EntityType;
  entity_id: UUID | null;
  summary: string;
  data: Record<string, unknown>;
  request_id: string | null;
  created_at: ISODateTime;
}
export interface Notification {
  id: UUID;
  user_id: UUID;
  event_type: string;
  title: string;
  message: string;
  entity_type: EntityType;
  entity_id: UUID | null;
  read: boolean;
  read_at: ISODateTime | null;
  created_at: ISODateTime;
}
export type NotificationPage = Page<Notification> & { unread_count: number };

// ---- RAG assistant (02 section 8) -----------------------------------------------------------------------
export type DocType = "POLICY_CLAUSE" | "CLAIM_NARRATIVE" | "CLAIM_SOP";
export type Visibility = "PUBLIC" | "OWNER" | "ADMIN";
export interface DocumentIn {
  doc_id?: UUID;
  doc_type: DocType;
  title: string;
  policy_plan_id: ProductType | null;
  version: number;
  effective_date: ISODate;
  visibility_role: Visibility;
  owner_user_id: UUID | null;
  /** exactly one of content / blob_name */
  content?: string;
  blob_name?: string;
}
export interface RagDocument {
  id: UUID;
  doc_id: UUID;
  doc_type: DocType;
  title: string;
  policy_plan_id: ProductType | null;
  version: number;
  effective_date: ISODate;
  visibility_role: Visibility;
  owner_user_id: UUID | null;
  blob_name: string;
  chunk_count: number;
  created_at: ISODateTime;
}
export interface Citation {
  chunk_id: UUID;
  doc_id: UUID;
  title: string;
  version: number;
  section: string;
}
export type EscalationReason = "LOW_CONFIDENCE" | "NO_ALLOWED_CONTEXT" | "CITATION_UNVERIFIED";
export interface RagAnswer {
  query_id: UUID;
  status: "ANSWERED" | "ESCALATED";
  answer: string | null;
  citations: Citation[];
  confidence: number;
  escalation_reason: EscalationReason | null;
  generator: "extractive" | "foundry" | null;
  /** kinds of PII removed from the question before use (AADHAAR, PAN, PHONE, EMAIL, CARD) */
  pii_removed: string[];
}

// ---- Plans + recommendation (02 section 2.1) --------------------------------------------------------------
export type PlanStatus = "ACTIVE" | "ARCHIVED";
export interface PlanInput {
  product_type: ProductType;
  name: string;
  tagline: string;
  description: string;
  min_coverage_inr: Rupees;
  max_coverage_inr: Rupees;
  /** annual premium as basis points of coverage (120 = 1.20%) */
  indicative_rate_bps: number;
  benefits: string[];
  exclusions: string[];
  tags: string[];
}
export interface Plan extends PlanInput {
  id: UUID;
  status: PlanStatus;
  created_at: ISODateTime;
  updated_at: ISODateTime;
}
export interface Requirements {
  product_type: ProductType;
  desired_coverage_inr: Rupees;
  max_annual_budget_inr?: Rupees;
  priorities?: string[];
}
export interface Recommendation {
  plan: Plan;
  score: number;
  indicative_annual_premium_inr: Rupees;
  within_budget: boolean | null;
  budget_over_pct: number | null;
  matched_tags: string[];
  score_breakdown: { coverage: number; budget: number; priorities: number; benefits: number };
}
export interface RecommendationResult {
  recommendations: Recommendation[];
  best_plan_id: UUID | null;
}

// ---- Client details (02 section 9) ------------------------------------------------------------------------
export type ProfileField = "full_name" | "date_of_birth" | "phone" | "email" | "pan" | "aadhaar_last4" | "address";
export interface Address {
  line1: string;
  city: string;
  state: string;
  pincode: string;
}
export interface ProfileInput {
  full_name: string;
  date_of_birth: ISODate;
  phone: string;
  email: string;
  pan: string | null;
  aadhaar_last4: string | null;
  address: Address;
}
/** Every value is MASKED by the server (04 section 8). */
export interface Profile {
  user_id: UUID;
  full_name: string;
  date_of_birth: string;
  phone: string;
  email: string;
  pan: string | null;
  aadhaar_last4: string | null;
  address: Address;
  created_at: ISODateTime;
  updated_at: ISODateTime;
}
export interface ProfileMatch {
  field: ProfileField;
  label: string;
  value: string;
}
export interface CustomerSummary {
  user_id: UUID;
  full_name: string;
  email: string;
  phone: string;
  updated_at: ISODateTime;
}
