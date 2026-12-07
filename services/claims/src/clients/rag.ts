/** Call (K): Claims -> Rag POST /internal/claim-assessments (02 §8.1, 01 §4). Rag answers 202 `{claim_id, state}` at
 * once and runs the assessment in the background. Anything else (any other status, incl. a 4xx) -> 502 (01 §3). */

import { z } from "zod";
import { upstreamUnavailable } from "../errors.js";
import type { AssessmentAccepted, AssessmentRequest } from "../domain/types.js";
import { callPeer } from "./http.js";
import type { CallContext, PeerOptions } from "./http.js";

export interface RagClient {
  requestAssessment(req: AssessmentRequest, ctx: CallContext): Promise<AssessmentAccepted>;
}

export const AssessmentAcceptedSchema = z.object({
  claim_id: z.string(),
  state: z.literal("RUNNING"),
});

export class HttpRagClient implements RagClient {
  constructor(private readonly opts: PeerOptions) {}

  async requestAssessment(req: AssessmentRequest, ctx: CallContext): Promise<AssessmentAccepted> {
    const res = await callPeer("rag", this.opts, "POST", "/internal/claim-assessments", ctx, req);
    if (res.status !== 202) throw upstreamUnavailable(`rag service rejected the assessment request (HTTP ${res.status})`);
    const parsed = AssessmentAcceptedSchema.safeParse(res.body);
    if (!parsed.success || parsed.data.claim_id !== req.claim_id) {
      throw upstreamUnavailable("rag service returned an unexpected assessment response");
    }
    return parsed.data;
  }
}
