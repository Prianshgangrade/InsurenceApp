/** Call (D): Claims -> Policy GET /internal/policies/{id}/coverage?incident_date=YYYY-MM-DD (02 §2).
 * 200 -> Coverage (shape-checked), 404 -> null (Claims maps it to 404), any other 4xx -> 502 (contract bug, 01 §3). */

import { z } from "zod";
import { upstreamUnavailable } from "../errors.js";
import type { Coverage } from "../domain/types.js";
import { callPeer } from "./http.js";
import type { CallContext, PeerOptions } from "./http.js";

export interface PolicyClient {
  getCoverage(policyId: string, incidentDate: string, ctx: CallContext): Promise<Coverage | null>;
}

const rupees = z.number().int().nonnegative();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const CoverageSchema = z.object({
  policy_id: z.string(),
  owner_user_id: z.string(),
  product_type: z.enum(["AUTO", "HEALTH", "HOME"]),
  status: z.enum(["PENDING_PAYMENT", "ACTIVE", "CANCELLED", "EXPIRED"]),
  covered: z.boolean(),
  reason: z.enum(["POLICY_NOT_ACTIVE", "INCIDENT_OUTSIDE_COVERAGE_PERIOD"]).nullable(),
  coverage_amount_inr: rupees,
  deductible_inr: rupees,
  start_date: isoDate.nullable(),
  end_date: isoDate.nullable(),
});

export class HttpPolicyClient implements PolicyClient {
  constructor(private readonly opts: PeerOptions) {}

  async getCoverage(policyId: string, incidentDate: string, ctx: CallContext): Promise<Coverage | null> {
    const path = `/internal/policies/${encodeURIComponent(policyId)}/coverage?incident_date=${encodeURIComponent(incidentDate)}`;
    const res = await callPeer("policy", this.opts, "GET", path, ctx);
    if (res.status === 404) return null;
    if (res.status !== 200) throw upstreamUnavailable(`policy service rejected the coverage check (HTTP ${res.status})`);
    const parsed = CoverageSchema.safeParse(res.body);
    if (!parsed.success || parsed.data.policy_id !== policyId) {
      throw upstreamUnavailable("policy service returned an unexpected coverage response");
    }
    return parsed.data;
  }
}
