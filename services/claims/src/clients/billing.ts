/** Call (E): Claims -> Billing POST /internal/payouts (02 §5), FAIL-FAST before the approval is persisted.
 * 201 (created) or 200 (idempotent replay on claim_id) -> Payout (shape-checked). Any 4xx -> 502 (01 §3). */

import { z } from "zod";
import { upstreamUnavailable } from "../errors.js";
import type { CreatePayoutRequest, Payout } from "../domain/types.js";
import { callPeer } from "./http.js";
import type { CallContext, PeerOptions } from "./http.js";

export interface BillingClient {
  createPayout(req: CreatePayoutRequest, ctx: CallContext): Promise<Payout>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const PayoutSchema = z.object({
  id: z.string().regex(UUID_RE),
  payout_number: z.string(),
  claim_id: z.string(),
  policy_id: z.string(),
  owner_user_id: z.string(),
  amount_inr: z.number().int().positive(),
  currency: z.literal("INR"),
  status: z.enum(["PENDING", "PAID"]),
  paid_at: z.string().nullable(),
  claim_synced: z.boolean(),
  created_at: z.string(),
});

export class HttpBillingClient implements BillingClient {
  constructor(private readonly opts: PeerOptions) {}

  async createPayout(req: CreatePayoutRequest, ctx: CallContext): Promise<Payout> {
    const res = await callPeer("billing", this.opts, "POST", "/internal/payouts", ctx, req);
    if (res.status !== 200 && res.status !== 201) {
      throw upstreamUnavailable(`billing service rejected the payout (HTTP ${res.status})`);
    }
    const parsed = PayoutSchema.safeParse(res.body);
    if (!parsed.success || parsed.data.claim_id !== req.claim_id) {
      throw upstreamUnavailable("billing service returned an unexpected payout response");
    }
    return parsed.data;
  }
}
