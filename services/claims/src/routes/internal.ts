/** Service-to-service routes (02 §4). Guarded by X-Internal-Key only; user headers are ignored. Never proxied. */

import { Router } from "express";
import type { Deps } from "../deps.js";
import { notFound } from "../errors.js";
import { claimEvent } from "../domain/events.js";
import { decideMarkPaid } from "../domain/markPaid.js";
import { toClaim } from "../domain/serialize.js";
import type { Actor } from "../domain/types.js";
import { callContext, readBody } from "./context.js";
import { loadClaim } from "./claims.js";
import { markPaidSchema, parseOrThrow } from "./validation.js";

const SYSTEM: Actor = { id: null, role: "SYSTEM" };

export function internalRouter(deps: Deps): Router {
  const router = Router();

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
