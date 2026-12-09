/** Service-to-service routes (02 §4). Guarded by X-Internal-Key only; user headers are ignored. Never proxied. */

import { Router } from "express";
import type { Deps } from "../deps.js";
import { notFound, upstreamUnavailable } from "../errors.js";
import { AUTO_REVIEW_NOTE, assertWithinAutoApprovalLimit } from "../domain/autoApprove.js";
import { claimEvent } from "../domain/events.js";
import { assertApprovedAmount, maxPayableInr } from "../domain/payable.js";
import { invalidTransition } from "../domain/stateMachine.js";
import { decideMarkPaid } from "../domain/markPaid.js";
import { toClaim } from "../domain/serialize.js";
import type { Actor } from "../domain/types.js";
import { callContext, readBody } from "./context.js";
import { casTransition, loadClaim } from "./claims.js";
import { autoApproveSchema, internalListQuerySchema, markPaidSchema, parseOrThrow } from "./validation.js";

const SYSTEM: Actor = { id: null, role: "SYSTEM" };

export function internalRouter(deps: Deps): Router {
  const router = Router();

  /** Agents (T): open claims for the admin pass, or one owner's history. Newest first, no paging. */
  router.get("/internal/claims", async (req, res) => {
    const q = parseOrThrow(internalListQuerySchema, req.query);
    const { items } = await deps.repo.list({ status: q.status, owner_user_id: q.owner_user_id }, 1, q.limit);
    res.json({ items: items.map(toClaim) });
  });

  /**
   * Agents (U): the admin copilot approves a small claim (04 §3.4). Order: SUBMITTED (409) -> product limit (422)
   * -> amount vs max_payable (422) -> CAS SUBMITTED -> UNDER_REVIEW -> Billing payout (E) -> CAS -> APPROVED.
   * A Billing failure leaves the claim UNDER_REVIEW for an ADMIN.
   */
  router.post("/internal/claims/:id/auto-approve", async (req, res) => {
    const input = parseOrThrow(autoApproveSchema, readBody(req, res));
    const claim = await loadClaim(deps, req.params.id);
    if (claim.status !== "SUBMITTED") throw invalidTransition(claim.status, "APPROVED"); // only from SUBMITTED
    assertWithinAutoApprovalLimit(claim);
    assertApprovedAmount(input.approved_amount_inr, maxPayableInr(claim.claimed_amount_inr, claim.policy_snapshot));
    const reviewed = await casTransition(deps, claim, "UNDER_REVIEW", {}, SYSTEM, AUTO_REVIEW_NOTE);
    await deps.notify.emit(claimEvent(reviewed, "SUBMITTED", "UNDER_REVIEW", SYSTEM, { auto_approval: true }), callContext(res));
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
      throw upstreamUnavailable(`billing already holds payout ${payout.id} for this claim with another amount`);
    }
    const approved = await casTransition(
      deps,
      reviewed,
      "APPROVED",
      { approved_amount_inr: input.approved_amount_inr, payout_id: payout.id },
      SYSTEM,
      input.note,
    );
    await deps.notify.emit(
      claimEvent(approved, "UNDER_REVIEW", "APPROVED", SYSTEM, {
        approved_amount_inr: input.approved_amount_inr,
        payout_id: payout.id,
        auto_approval: true,
      }),
      callContext(res),
    );
    res.json(toClaim(approved));
  });

  /** Billing (F) after a payout is disbursed: APPROVED -> PAID; idempotent for the same payout_id. */
  router.post("/internal/claims/:id/mark-paid", async (req, res) => {
    const input = parseOrThrow(markPaidSchema, readBody(req, res));
    let claim = await loadClaim(deps, req.params.id);
    // A lost compare-and-set race re-reads and decides again (the winner may have made this an idempotent replay).
    for (;;) {
      if (decideMarkPaid(claim, input.payout_id) === "ALREADY_PAID") {
        res.json(toClaim(claim)); // no change, no event
        return;
      }
      const now = deps.clock();
      const updated = await deps.repo.transition(claim.id, "APPROVED", "PAID", {}, {
        status: "PAID",
        changed_at: now,
        changed_by_user_id: null,
        note: null,
      }, now);
      if (updated) {
        await deps.notify.emit(
          claimEvent(updated, "APPROVED", "PAID", SYSTEM, { payout_id: input.payout_id, paid_at: input.paid_at }),
          callContext(res),
        );
        res.json(toClaim(updated));
        return;
      }
      const current = await deps.repo.findById(claim.id);
      if (!current) throw notFound();
      claim = current;
    }
  });

  return router;
}
