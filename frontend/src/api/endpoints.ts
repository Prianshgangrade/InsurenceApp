// One typed function per gateway route in context/02-api-contracts.md. Paths are PUBLIC paths minus /api/v1
// (the base URL already includes it). /internal/* is never called from here.
import { readFileBytes } from "../lib/files.ts";
import { http, isApiError } from "./client.ts";
import type {
  Assessment,
  AuditEvent,
  CustomerSummary,
  AuthToken,
  BillingSummary,
  Claim,
  ClaimAssessment,
  ClaimStats,
  ClaimStatus,
  ClaimSubmission,
  CreateClaimRequest,
  CreateClaimSubmissionRequest,
  DocType,
  DocumentIn,
  EntityType,
  IncidentSource,
  IncidentStatus,
  Invoice,
  InvoiceStatus,
  LedgerAccount,
  LedgerEntry,
  Notification,
  NotificationPage,
  Page,
  PayInvoiceResponse,
  Payout,
  PayoutStatus,
  Plan,
  PlanInput,
  PlanStatus,
  Policy,
  PolicyStats,
  PolicyStatus,
  ProductType,
  Profile,
  ProfileField,
  ProfileInput,
  ProfileMatch,
  Quote,
  QuoteInput,
  QuoteStatus,
  RagAnswer,
  RagDocument,
  Requirements,
  RecommendationResult,
  RiskTier,
  SecurityIncident,
  StandingStatus,
  SystemHealth,
  User,
  UserSecurityRecord,
  UserStanding,
  UUID,
} from "./types.ts";

export interface PageParams {
  page?: number;
  page_size?: number;
}

export const api = {
  auth: {
    login: (email: string, password: string) =>
      http.post<AuthToken>("/auth/login", { email, password }, { auth: false }),
    me: () => http.get<User>("/auth/me"),
  },
  system: {
    health: () => http.get<SystemHealth>("/system/health"),
  },
  quotes: {
    create: (input: QuoteInput) => http.post<Quote>("/quotes", input),
    list: (q: PageParams & { status?: QuoteStatus; product_type?: ProductType } = {}) =>
      http.get<Page<Quote>>("/quotes", q),
    get: (id: UUID) => http.get<Quote>(`/quotes/${id}`),
  },
  policies: {
    create: (quote_id: UUID) => http.post<Policy>("/policies", { quote_id }),
    list: (q: PageParams & { status?: PolicyStatus; product_type?: ProductType; owner_user_id?: UUID } = {}) =>
      http.get<Page<Policy>>("/policies", q),
    stats: () => http.get<PolicyStats>("/policies/stats"),
    get: (id: UUID) => http.get<Policy>(`/policies/${id}`),
    cancel: (id: UUID, reason?: string) => http.post<Policy>(`/policies/${id}/cancel`, reason ? { reason } : {}),
  },
  underwriting: {
    list: (q: PageParams & { decision?: "APPROVED" | "DECLINED"; risk_tier?: RiskTier; product_type?: ProductType } = {}) =>
      http.get<Page<Assessment>>("/underwriting/assessments", q),
    get: (id: UUID) => http.get<Assessment>(`/underwriting/assessments/${id}`),
  },
  claims: {
    create: (input: CreateClaimRequest) => http.post<Claim>("/claims", input),
    list: (q: PageParams & { status?: ClaimStatus; policy_id?: UUID; owner_user_id?: UUID } = {}) =>
      http.get<Page<Claim>>("/claims", q),
    stats: () => http.get<ClaimStats>("/claims/stats"),
    get: (id: UUID) => http.get<Claim>(`/claims/${id}`),
    review: (id: UUID, note?: string) => http.post<Claim>(`/claims/${id}/review`, note ? { note } : {}),
    approve: (id: UUID, approved_amount_inr: number, note?: string) =>
      http.post<Claim>(`/claims/${id}/approve`, note ? { approved_amount_inr, note } : { approved_amount_inr }),
    reject: (id: UUID, reason: string) => http.post<Claim>(`/claims/${id}/reject`, { reason }),
    /** ADMIN: ask Rag to (re)run the claim assessment (02 section 4); the result is read with api.rag.claimAssessment. */
    runAssessment: (id: UUID) => http.post<{ claim_id: UUID; state: "RUNNING" }>(`/claims/${id}/assessment`, {}),
  },
  billing: {
    invoices: (q: PageParams & { status?: InvoiceStatus; policy_id?: UUID } = {}) =>
      http.get<Page<Invoice>>("/billing/invoices", q),
    invoice: (id: UUID) => http.get<Invoice>(`/billing/invoices/${id}`),
    pay: (id: UUID, token: string) =>
      http.post<PayInvoiceResponse>(`/billing/invoices/${id}/pay`, { payment_method: { type: "CARD", token } }),
    payouts: (q: PageParams & { status?: PayoutStatus; claim_id?: UUID } = {}) =>
      http.get<Page<Payout>>("/billing/payouts", q),
    payout: (id: UUID) => http.get<Payout>(`/billing/payouts/${id}`),
    disburse: (id: UUID) => http.post<Payout>(`/billing/payouts/${id}/disburse`, {}),
    ledger: (q: PageParams & { account?: LedgerAccount; ref_type?: "INVOICE" | "PAYOUT"; ref_id?: UUID } = {}) =>
      http.get<Page<LedgerEntry>>("/billing/ledger", q),
    summary: () => http.get<BillingSummary>("/billing/summary"),
  },
  notifications: {
    list: (q: PageParams & { unread?: boolean } = {}) => http.get<NotificationPage>("/notifications", q),
    markRead: (id: UUID) => http.post<Notification>(`/notifications/${id}/read`, {}),
    readAll: () => http.post<{ updated: number }>("/notifications/read-all", {}),
  },
  plans: {
    list: (q: PageParams & { product_type?: ProductType; q?: string; tag?: string; status?: PlanStatus } = {}) =>
      http.get<Page<Plan>>("/plans", q),
    get: (id: UUID) => http.get<Plan>(`/plans/${id}`),
    create: (input: PlanInput) => http.post<Plan>("/plans", input),
    update: (id: UUID, input: PlanInput) => http.put<Plan>(`/plans/${id}`, input),
    archive: (id: UUID) => http.post<Plan>(`/plans/${id}/archive`, {}),
    restore: (id: UUID) => http.post<Plan>(`/plans/${id}/restore`, {}),
    recommend: (req: Requirements) => http.post<RecommendationResult>("/plans/recommend", req),
  },
  profile: {
    get: () => http.get<Profile>("/profile"),
    save: (input: ProfileInput) => http.put<Profile>("/profile", input),
    reveal: (fields: ProfileField[]) => http.post<{ values: Partial<ProfileInput> }>("/profile/reveal", { fields }),
    search: (q: string) => http.get<{ items: ProfileMatch[] }>("/profile/search", { q }),
    customers: (by: { email?: string; phone?: string; pan?: string }) =>
      http.get<{ items: CustomerSummary[] }>("/profile/customers", by),
  },
  rag: {
    query: (question: string, policy_plan_id?: ProductType | null) =>
      http.post<RagAnswer>("/rag/query", policy_plan_id ? { question, policy_plan_id } : { question }),
    documents: (q: PageParams & { doc_type?: DocType; policy_plan_id?: ProductType } = {}) =>
      http.get<Page<RagDocument>>("/rag/documents", q),
    addDocument: (doc: DocumentIn) => http.post<RagDocument>("/rag/documents", doc),
    // ---- claim documents + assessment (02 section 8.1) ----
    createClaimSubmission: (input: CreateClaimSubmissionRequest) => http.post<ClaimSubmission>("/rag/claim-submissions", input),
    claimSubmission: (id: UUID) => http.get<ClaimSubmission>(`/rag/claim-submissions/${id}`),
    /** PUT the file's raw bytes (not JSON); the server replaces any earlier file for that requirement. */
    uploadClaimDocument: async (submissionId: UUID, requirementCode: string, file: File) =>
      http.putRaw<ClaimSubmission>(
        `/rag/claim-submissions/${submissionId}/documents/${encodeURIComponent(requirementCode)}`,
        await readFileBytes(file),
        file.type,
        { filename: file.name },
      ),
    /** Authenticated download of a stored claim document, for viewing. */
    claimDocumentBlob: (submissionId: UUID, requirementCode: string) =>
      http.getBlob(`/rag/claim-submissions/${submissionId}/documents/${encodeURIComponent(requirementCode)}/file`),
    /** ADMIN. `null` = no assessment yet (404). */
    claimAssessment: async (claimId: UUID): Promise<ClaimAssessment | null> => {
      try {
        return await http.get<ClaimAssessment>(`/rag/claim-assessments/${claimId}`);
      } catch (e) {
        if (isApiError(e) && e.status === 404) return null;
        throw e;
      }
    },
  },
  /** ADMIN only (02 section 10): prompt-injection incidents and the ban list. Nothing here is ever automatic. */
  security: {
    incidents: (q: PageParams & { status?: IncidentStatus; user_id?: UUID; source?: IncidentSource } = {}) =>
      http.get<Page<SecurityIncident>>("/security/incidents", q),
    dismiss: (id: UUID) => http.post<SecurityIncident>(`/security/incidents/${id}/dismiss`, {}),
    users: (q: PageParams & { status?: StandingStatus } = {}) => http.get<Page<UserStanding>>("/security/users", q),
    user: (userId: UUID) => http.get<UserSecurityRecord>(`/security/users/${userId}`),
    ban: (userId: UUID, reason: string) => http.post<UserStanding>(`/security/users/${userId}/ban`, { reason }),
    unban: (userId: UUID, reason: string | null) => http.post<UserStanding>(`/security/users/${userId}/unban`, { reason }),
  },
  audit: {
    list: (
      q: PageParams & {
        event_type?: string;
        entity_type?: EntityType;
        entity_id?: UUID;
        actor_user_id?: UUID;
        from?: string;
        to?: string;
      } = {},
    ) => http.get<Page<AuditEvent>>("/audit/events", q),
    get: (id: UUID) => http.get<AuditEvent>(`/audit/events/${id}`),
  },
};
