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
  /** optional: a Rag ClaimSubmission (02 section 8.1) holding the claim's documents */
  submission_id?: UUID | null;
}
export interface Claim {
  id: UUID;
  claim_number: string;
  policy_id: UUID;
  owner_user_id: UUID;
  status: ClaimStatus;
  /** the documents submission linked at filing time, else null */
  submission_id: UUID | null;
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

// ---- Claim documents and claim assessment (02 section 8.1) ---------------------------------------------------
export type DocumentStatus = "ACCEPTED" | "NEEDS_ATTENTION";
export interface RequiredDocument {
  /** slug of the label: a-z 0-9 "-", unique within the list */
  code: string;
  label: string;
  description: string | null;
}
export interface DocumentAnalysis {
  readable: boolean;
  detected_type: string | null;
  matches_requirement: boolean | null;
  document_date: ISODate | null;
  total_amount_inr: Rupees | null;
  summary: string | null;
  /** client-facing sentences */
  issues: string[];
}
export type ClaimDocumentContentType = "application/pdf" | "image/jpeg" | "image/png";
export interface ClaimDocument {
  requirement_code: string;
  filename: string;
  content_type: ClaimDocumentContentType;
  size_bytes: number;
  status: DocumentStatus;
  analysis: DocumentAnalysis;
  uploaded_at: ISODateTime;
}
export interface WordingRef {
  doc_id: UUID;
  title: string;
  version: number;
  effective_date: ISODate;
}
export type ChecklistStatus = "READY" | "NO_REQUIREMENTS" | "NO_WORDING";
export interface ClaimSubmission {
  id: UUID;
  owner_user_id: UUID;
  policy_id: UUID;
  claim_type: ClaimType;
  status: "OPEN" | "USED";
  claim_id: UUID | null;
  checklist_status: ChecklistStatus;
  wording: WordingRef | null;
  requirements: RequiredDocument[];
  documents: ClaimDocument[];
  complete: boolean;
  created_at: ISODateTime;
}
export interface CreateClaimSubmissionRequest {
  policy_id: UUID;
  claim_type: ClaimType;
  incident_date: ISODate;
}
export type Verdict = "ELIGIBLE" | "NOT_ELIGIBLE" | "NEEDS_REVIEW";
export type WarningCode =
  | "MISSING_DOCUMENTS"
  | "DOCUMENT_NEEDS_ATTENTION"
  | "AMOUNT_NOT_SUPPORTED"
  | "NO_REQUIRED_DOCUMENTS"
  | "NO_WORDING"
  | "CITATION_UNVERIFIED"
  | "NO_MODEL"
  | "INJECTION_SUSPECTED";
export interface ClaimAssessment {
  claim_id: UUID;
  submission_id: UUID | null;
  policy_id: UUID;
  state: "RUNNING" | "READY" | "FAILED";
  verdict: Verdict | null;
  summary: string | null;
  reasons: { finding: string; clauses: Citation[] }[];
  document_findings: {
    requirement_code: string;
    label: string;
    present: boolean;
    status: DocumentStatus | null;
    finding: string;
  }[];
  warnings: { code: WarningCode; message: string }[];
  wording: (WordingRef & { as_of: ISODate }) | null;
  claimed_amount_inr: Rupees;
  documented_amount_inr: Rupees | null;
  max_payable_inr: Rupees;
  assessor: "foundry" | "none";
  error: string | null;
  created_at: ISODateTime;
  updated_at: ISODateTime;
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

// ---- Security: prompt-injection incidents and bans (02 section 10) ---------------------------------------------
export type IncidentSource = "ASSISTANT_QUESTION" | "CLAIM_DESCRIPTION" | "CLAIM_DOCUMENT" | "AGENT_MESSAGE";
export type IncidentPattern =
  | "IGNORE_INSTRUCTIONS"
  | "ROLE_OVERRIDE"
  | "PROMPT_PROBE"
  | "VERDICT_FORCING"
  | "TAG_BREAKOUT"
  | "CHAT_MARKUP"
  | "JAILBREAK_PHRASE";
export type IncidentStatus = "OPEN" | "DISMISSED";
export interface SecurityIncident {
  id: UUID;
  user_id: UUID;
  source: IncidentSource;
  patterns: IncidentPattern[];
  claim_id: UUID | null;
  submission_id: UUID | null;
  requirement_code: string | null;
  /** Attacker-supplied text (PII-redacted, at most 200 characters). ADMIN eyes only. */
  snippet: string;
  status: IncidentStatus;
  request_id: string | null;
  created_at: ISODateTime;
  reviewed_by_user_id: UUID | null;
  reviewed_at: ISODateTime | null;
}
export type StandingStatus = "ACTIVE" | "BANNED";
export interface UserStanding {
  user_id: UUID;
  status: StandingStatus;
  incident_count: number;
  open_incident_count: number;
  last_incident_at: ISODateTime | null;
  banned_at: ISODateTime | null;
  banned_by_user_id: UUID | null;
  ban_reason: string | null;
  updated_at: ISODateTime;
}
export interface BanAction {
  id: UUID;
  user_id: UUID;
  action: "BAN" | "UNBAN";
  reason: string | null;
  actor_user_id: UUID;
  created_at: ISODateTime;
}
export interface UserSecurityRecord {
  standing: UserStanding;
  actions: BanAction[];
}

// ---- Agents (02 section 11) ----------------------------------------------------------------------------------
export type RefKind = "POLICY" | "CLAIM" | "INVOICE" | "PAYOUT";
export interface AgentReference {
  kind: RefKind;
  id: UUID;
  number: string;
}
export interface AgentReply {
  conversation_id: UUID;
  message_id: UUID;
  status: "ANSWERED" | "CANNOT_HELP";
  reply: string;
  references: AgentReference[];
  citations: Citation[];
  tools_used: string[];
  planner: "foundry" | "rules";
  guard: "PASSED" | "REPLACED";
  pii_removed: string[];
  memories_used: number;
}
export interface MemoryNote {
  id: UUID;
  kind: "PREFERENCE" | "INTEREST" | "CONTEXT";
  text: string;
  created_at: ISODateTime;
}
export interface ConversationMessage {
  id: UUID;
  role: "user" | "agent";
  text: string;
  references: AgentReference[];
  citations: Citation[];
  created_at: ISODateTime;
}
export interface ConversationSummary {
  id: UUID;
  agent: "self_service" | "chat";
  title: string;
  message_count: number;
  created_at: ISODateTime;
  updated_at: ISODateTime;
}
export interface Conversation extends ConversationSummary {
  messages: ConversationMessage[];
}
export type UpdateKind =
  | "POLICY_ACTIVATED"
  | "POLICY_CANCELLED"
  | "PAYMENT_FAILED"
  | "CLAIM_SUBMITTED"
  | "CLAIM_UNDER_REVIEW"
  | "CLAIM_APPROVED"
  | "CLAIM_REJECTED"
  | "CLAIM_PAID"
  | "INVOICE_DUE_SOON"
  | "POLICY_EXPIRING_30"
  | "POLICY_EXPIRING_7";
export interface AgentUpdate {
  id: UUID;
  user_id: UUID;
  kind: UpdateKind;
  entity_type: "POLICY" | "CLAIM" | "INVOICE" | "PAYMENT";
  entity_id: UUID | null;
  number: string | null;
  title: string;
  message: string;
  next_step: string | null;
  summary: string;
  summary_writer: "foundry" | "template";
  read: boolean;
  read_at: ISODateTime | null;
  email: "SIMULATED" | "OFF";
  created_at: ISODateTime;
}
export type AgentUpdatePage = Page<AgentUpdate> & { unread_count: number };
export interface AgentPreferences {
  email_updates: boolean;
  updated_at: ISODateTime | null;
}
export interface OutboxEmail {
  id: UUID;
  update_id: UUID;
  recipient_user_id: UUID;
  to: string;
  subject: string;
  body: string;
  file: string;
  created_at: ISODateTime;
}

// ---- Later agents (02 section 11.1, 11.2) -------------------------------------------------------------------
export type DraftField = "policy" | "claim_type" | "incident_date" | "claimed_amount_inr";
export interface ClaimDraft {
  policy_id: UUID | null;
  policy_number: string | null;
  claim_type: ClaimType | null;
  incident_date: ISODate | null;
  claimed_amount_inr: number | null;
  description: string;
  missing: DraftField[];
  notes: string[];
  drafter: "foundry" | "rules";
  pii_removed: string[];
}
export interface PlanAdvice {
  requirements: Requirements | null;
  missing: ("product_type" | "desired_coverage_inr")[];
  recommendation: RecommendationResult | null;
  explanation: string;
  extractor: "foundry" | "rules";
  explainer: "foundry" | "template";
  guard: "PASSED" | "REPLACED";
  pii_removed: string[];
}
export type FraudSignalCode =
  | "EARLY_CLAIM"
  | "NEAR_COVERAGE_LIMIT"
  | "FREQUENT_CLAIMS"
  | "DUPLICATE_INCIDENT"
  | "LATE_REPORT"
  | "ASSESSMENT_NOT_ELIGIBLE"
  | "ASSESSMENT_NEEDS_REVIEW"
  | "AMOUNT_NOT_SUPPORTED"
  | "DOCUMENT_PROBLEMS"
  | "INJECTION_SUSPECTED";
export type FraudLevel = "LOW" | "MEDIUM" | "HIGH";
export interface FraudReport {
  claim_id: UUID;
  claim_number: string;
  owner_user_id: UUID;
  policy_id: UUID;
  product_type: ProductType;
  claim_status: ClaimStatus;
  claimed_amount_inr: number;
  score: number;
  level: FraudLevel;
  signals: { code: FraudSignalCode; points: number; detail: string }[];
  explanation: string;
  explainer: "foundry" | "template";
  assessment_state: "NONE" | "RUNNING" | "READY" | "FAILED";
  created_at: ISODateTime;
  updated_at: ISODateTime;
}
export type CopilotReason =
  | "OVER_LIMIT"
  | "NOTHING_PAYABLE"
  | "NO_ASSESSMENT"
  | "ASSESSMENT_FAILED"
  | "NOT_ELIGIBLE"
  | "ASSESSMENT_WARNINGS"
  | "FRAUD_RISK"
  | "USER_BANNED"
  | "CLAIMS_REFUSED";
export interface CopilotDecision {
  claim_id: UUID;
  claim_number: string;
  owner_user_id: UUID;
  product_type: ProductType;
  claimed_amount_inr: number;
  limit_inr: number;
  approved_amount_inr: number | null;
  decision: "AUTO_APPROVED" | "LEFT_FOR_ADMIN";
  reasons: CopilotReason[];
  fraud_score: number | null;
  created_at: ISODateTime;
}
export interface CopilotStatus {
  enabled: boolean;
  limits_inr: Record<ProductType, number>;
}
export interface CopilotRun {
  enabled: boolean;
  scanned: number;
  evaluated: number;
  auto_approved: number;
  left_for_admin: number;
  waiting: number;
}
export interface BanSuggestion {
  user_id: UUID;
  suggestion: "SUGGEST_BAN" | "WATCH" | "LIKELY_FALSE_ALARM";
  score: number;
  open_incident_count: number;
  sources: IncidentSource[];
  patterns: IncidentPattern[];
  first_incident_at: ISODateTime;
  last_incident_at: ISODateTime;
  reasons: string[];
  draft_ban_reason: string | null;
}
