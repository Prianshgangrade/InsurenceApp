/** GET /health - unauthenticated; 200 UP when MongoDB answers, 503 DOWN otherwise (02 §0.1). Not an ApiError body. */

import { Router } from "express";
import type { Deps } from "../deps.js";
import { toIso } from "../domain/time.js";

export const SERVICE_NAME = "claims";
export const VERSION = "1.0.0";

export interface HealthState {
  bootstrapped: boolean;
}

async function pingWithin(deps: Deps): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), deps.healthTimeoutMs);
  });
  try {
    return await Promise.race([deps.repo.ping().catch(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function healthRouter(deps: Deps, state: HealthState): Router {
  const router = Router();
  router.get("/health", async (_req, res) => {
    const mongoUp = await pingWithin(deps);
    if (mongoUp && !state.bootstrapped) {
      // Mongo was down at startup: finish the idempotent index bootstrap now.
      try {
        await deps.repo.bootstrap();
        state.bootstrapped = true;
      } catch (err) {
        deps.log.warn("index bootstrap retry failed", { error: err instanceof Error ? err.message : String(err) });
      }
    }
    res.status(mongoUp ? 200 : 503).json({
      service: SERVICE_NAME,
      status: mongoUp ? "UP" : "DOWN",
      version: VERSION,
      time: toIso(deps.clock()),
      checks: { mongo: mongoUp ? "UP" : "DOWN" },
    });
  });
  return router;
}
