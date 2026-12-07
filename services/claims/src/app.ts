/** App factory: createApp(deps) wires the shared pipeline and the routes. index.ts supplies real deps; tests inject
 * the in-memory repo (or live Mongo) and in-process peer fakes. */

import express from "express";
import type { Express } from "express";
import type { Deps } from "./deps.js";
import { deferredJsonBody, errorHandler, internalKeyGuard, notFoundFallback, requestId } from "./middleware.js";
import { claimsRouter } from "./routes/claims.js";
import { healthRouter } from "./routes/health.js";
import type { HealthState } from "./routes/health.js";
import { internalRouter } from "./routes/internal.js";

export interface ClaimsApp extends Express {
  healthState: HealthState;
}

export function createApp(deps: Deps, state: HealthState = { bootstrapped: false }): ClaimsApp {
  const app = express() as ClaimsApp;
  app.disable("x-powered-by");
  app.disable("etag");
  app.set("query parser", "simple");
  app.healthState = state;

  app.use(requestId(deps.log));
  app.use(internalKeyGuard(deps.internalKey));
  app.use(deferredJsonBody());

  app.use(healthRouter(deps, state));
  app.use(claimsRouter(deps));
  app.use(internalRouter(deps));

  app.use(notFoundFallback);
  app.use(errorHandler(deps.log));
  return app;
}
