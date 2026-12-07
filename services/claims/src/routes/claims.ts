/** Public claim routes (02 §4). Handlers are thin: identity/role -> body -> schema -> domain decisions -> repo -> event.
 * Static paths (/claims/stats) are registered before /claims/:id. */

import { Router } from "express";
import type { Response } from "express";
import type { Deps } from "../deps.js";
import { ApiError, notFound, upstreamUnavailable } from "../errors.js";
import { assessmentRequest } from "../domain/assessment.js";
import { evaluateCoverage } from "../domain/coverage.js";
import { claimEvent } from "../domain/events.js";
import { assertApprovedAmount, maxPayableInr } from "../domain/payable.js";
import { assertTransition, invalidTransition } from "../domain/stateMachine.js";
import { toClaim } from "../domain/serialize.js";
import { utcDate } from "../domain/time.js";
import type { Actor, ClaimRecord, ClaimStatus } from "../domain/types.js";
import type { TransitionSet } from "../repo/types.js";
import { callContext, currentUser, readBody, requireRole } from "./context.js";
import type { CurrentUser } from "./context.js";
import {
  approveSchema,
  assessmentSchema,
  createClaimSchema,
  isUuid,
  listQuerySchema,
  parseOrThrow,
  rejectSchema,
  reviewSchema,
} from "./validation.js";

/** Loads a claim; a malformed id cannot exist -> 404. */
export async function loadClaim(deps: Deps, id: string): Promise<ClaimRecord> {
  const claim = isUuid(id) ? await deps.repo.findById(id) : null;
  if (!claim) throw notFound();
  return claim;
}

/** Compare-and-set `expected -> to`; when nothing matched, re-read to answer 404 vs 409 (03 §4). */
export async function casTransition(
  deps: Deps,
  claim: ClaimRecord,
  to: ClaimStatus,
  set: TransitionSet,
  actor: Actor,
  note: string | null,
): Promise<ClaimRecord> {
  const now = deps.clock();
  const updated = await deps.repo.transition(claim.id, claim.status, to, set, {
    status: to,
    changed_at: now,
    changed_by_user_id: actor.id,
    note,
  }, now);
  if (updated) return updated;
  const current = await deps.repo.findById(claim.id);
  if (!current) throw notFound();
  throw invalidTransition(current.status, to);
}

async function emit(deps: Deps, res: Response, claim: ClaimRecord, from: ClaimStatus | null, to: ClaimStatus, actor: Actor, extra?: Record<string, unknown>) {
  await deps.notify.emit(claimEvent(claim, from, to, actor, extra), callContext(res));
}

const actorOf = (user: CurrentUser): Actor => ({ id: user.id, role: user.role });

export function claimsRouter(deps: Deps): Router {
  const router = Router();

  router.post("/claims", async (req, res) => {
    const user = requireRole(currentUser(req), "CLIENT");
    const input = parseOrThrow(createClaimSchema(utcDate(deps.clock())), readBody(req, res));
    // FAIL-FAST (01 §5): coverage check (D) before anything is persisted.
    const coverage = await deps.policy.getCoverage(input.policy_id, input.incident_date, callContext(res));
    const snapshot = evaluateCoverage(coverage, user.id, input.claimed_amount_inr);
    const now = deps.clock();
    const claim: ClaimRecord = {
      id: deps.newId(),
      policy_id: input.policy_id,
      owner_user_id: user.id,
      status: "SUBMITTED",
      claim_type: input.claim_type,
      incident_date: input.incident_date,
      description: input.description,
      claimed_amount_inr: input.claimed_amount_inr,
      approved_amount_inr: null,
      rejection_reason: null,
      reviewer_user_id: null,
      payout_id: null,
      submission_id: input.submission_id ?? null,
      policy_snapshot: snapshot,
      status_history: [{ status: "SUBMITTED", changed_at: now, changed_by_user_id: user.id, note: null }],
      created_at: now,
      updated_at: now,
    };
    await deps.repo.insert(claim);
    await emit(deps, res, claim, null, "SUBMITTED", actorOf(user));
    // BEST-EFFORT (01 §5, call K): ask Rag for a recommendation after the claim is committed. A failure is logged
    // (code only, never the description) and never changes the response.
    try {
      await deps.rag.requestAssessment(assessmentRequest(claim), callContext(res));
    } catch (err) {
      deps.log.warn("claim assessment request failed", {
        claim_id: claim.id,
        code: err instanceof ApiError ? err.code : "UNKNOWN",
      });
    }
    res.status(201).json(toClaim(claim));
  });

  router.get("/claims", async (req, res) => {
    const user = currentUser(req);
    const query: Record<string, unknown> = { ...(req.query as Record<string, unknown>) };
    if (user.role === "CLIENT") delete query.owner_user_id; // ignored and forced to self (02 §0)
    const q = parseOrThrow(listQuerySchema, query);
    const owner = user.role === "CLIENT" ? user.id : q.owner_user_id;
    const { items, total } = await deps.repo.list(
      { owner_user_id: owner, status: q.status, policy_id: q.policy_id },
      q.page,
      q.page_size,
    );
    res.json({ items: items.map(toClaim), page: q.page, page_size: q.page_size, total });
  });

  router.get("/claims/stats", async (req, res) => {
    requireRole(currentUser(req), "ADMIN");
    res.json(await deps.repo.stats());
  });

  router.get("/claims/:id", async (req, res) => {
    const user = currentUser(req);
    const claim = await loadClaim(deps, req.params.id);
    if (user.role === "CLIENT" && claim.owner_user_id !== user.id) throw notFound(); // never leak existence
    res.json(toClaim(claim));
  });

  // Admin re-run of the recommendation (02 §4): same request as at filing; Rag failures are surfaced, not swallowed.
  router.post("/claims/:id/assessment", async (req, res) => {
    requireRole(currentUser(req), "ADMIN");
    parseOrThrow(assessmentSchema, readBody(req, res));
    const claim = await loadClaim(deps, req.params.id);
    const accepted = await deps.rag.requestAssessment(assessmentRequest(claim), callContext(res));
    res.status(202).json(accepted);
  });

  router.post("/claims/:id/review", async (req, res) => {
    const user = requireRole(currentUser(req), "ADMIN");
    const input = parseOrThrow(reviewSchema, readBody(req, res));
    const claim = await loadClaim(deps, req.params.id);
    assertTransition(claim.status, "UNDER_REVIEW");
    const updated = await casTransition(deps, claim, "UNDER_REVIEW", { reviewer_user_id: user.id }, actorOf(user), input.note ?? null);
    await emit(deps, res, updated, claim.status, "UNDER_REVIEW", actorOf(user));
    res.json(toClaim(updated));
  });

  router.post("/claims/:id/approve", async (req, res) => {
    const user = requireRole(currentUser(req), "ADMIN");
    const input = parseOrThrow(approveSchema, readBody(req, res));
    const claim = await loadClaim(deps, req.params.id);
    // 02 §4 approve order: transition (409) -> amount vs max_payable (422) -> Billing payout (E, FAIL-FAST) -> CAS.
    assertTransition(claim.status, "APPROVED");
    assertApprovedAmount(input.approved_amount_inr, maxPayableInr(claim.claimed_amount_inr, claim.policy_snapshot));
    const payout = await deps.billing.createPayout(
      {
        claim_id: claim.id,
        policy_id: claim.policy_id,
        owner_user_id: claim.owner_user_id,
        amount_inr: input.approved_amount_inr,
      },
      callContext(res),
    );
    if (payout.amount_inr !== input.approved_amount_inr) {
      // Billing is idempotent on claim_id: an earlier, unfinished approval already created a payout for another
      // amount. Persisting a mismatching approval would desynchronise claim and payout, so fail without writing.
      throw upstreamUnavailable(
        `billing already holds payout ${payout.id} for this claim with amount ${payout.amount_inr}; approve that amount`,
      );
    }
    const updated = await casTransition(
      deps,
      claim,
      "APPROVED",
      { approved_amount_inr: input.approved_amount_inr, payout_id: payout.id, reviewer_user_id: user.id },
      actorOf(user),
      input.note ?? null,
    );
    await emit(deps, res, updated, claim.status, "APPROVED", actorOf(user), {
      approved_amount_inr: input.approved_amount_inr,
      payout_id: payout.id,
    });
    res.json(toClaim(updated));
  });

  router.post("/claims/:id/reject", async (req, res) => {
    const user = requireRole(currentUser(req), "ADMIN");
    const input = parseOrThrow(rejectSchema, readBody(req, res));
    const claim = await loadClaim(deps, req.params.id);
    assertTransition(claim.status, "REJECTED");
    const updated = await casTransition(
      deps,
      claim,
      "REJECTED",
      { rejection_reason: input.reason.trim() },
      actorOf(user),
      null,
    );
    await emit(deps, res, updated, claim.status, "REJECTED", actorOf(user));
    res.json(toClaim(updated));
  });

  return router;
}
