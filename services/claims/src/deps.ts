/** Everything the app needs, injected by createApp() so tests can swap the store and the peers. */

import type { BillingClient } from "./clients/billing.js";
import type { NotifyClient } from "./clients/notify.js";
import type { PolicyClient } from "./clients/policy.js";
import type { RagClient } from "./clients/rag.js";
import type { Logger } from "./logger.js";
import type { ClaimsRepository } from "./repo/types.js";

export interface Deps {
  repo: ClaimsRepository;
  policy: PolicyClient;
  billing: BillingClient;
  notify: NotifyClient;
  rag: RagClient;
  internalKey: string;
  log: Logger;
  /** Injectable clock (UTC). */
  clock: () => Date;
  /** Claim id generator (UUIDv4). */
  newId: () => string;
  /** Upper bound for the Mongo ping in GET /health. */
  healthTimeoutMs: number;
}
