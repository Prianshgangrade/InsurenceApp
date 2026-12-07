/** Claims service entry point. Run natively:  npm start   (tsx src/index.ts; env from the shell or ./.env) */

import { randomUUID } from "node:crypto";
import { createApp } from "./app.js";
import { HttpBillingClient } from "./clients/billing.js";
import { HttpNotifyClient } from "./clients/notify.js";
import { HttpPolicyClient } from "./clients/policy.js";
import { HttpRagClient } from "./clients/rag.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { MongoClaimsRepository } from "./repo/mongo.js";

const SERVICE_TIMEOUT_MS = 5000; // service -> service (01 §3)
const NOTIFY_TIMEOUT_MS = 2000; // calls to Notify (01 §3)

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config.logLevel);
  const repo = MongoClaimsRepository.fromUrl(config.mongoUrl);
  const peer = (baseUrl: string, timeoutMs: number) => ({ baseUrl, internalKey: config.internalApiKey, timeoutMs });

  const state = { bootstrapped: false };
  try {
    await repo.bootstrap();
    state.bootstrapped = true;
  } catch (err) {
    // Mongo down at startup is not fatal: /health reports DOWN and retries the bootstrap.
    log.warn("index bootstrap deferred (database unreachable?)", { error: err instanceof Error ? err.message : String(err) });
  }

  const app = createApp(
    {
      repo,
      policy: new HttpPolicyClient(peer(config.policyUrl, SERVICE_TIMEOUT_MS)),
      billing: new HttpBillingClient(peer(config.billingUrl, SERVICE_TIMEOUT_MS)),
      notify: new HttpNotifyClient(peer(config.notifyUrl, NOTIFY_TIMEOUT_MS), log),
      rag: new HttpRagClient(peer(config.ragUrl, SERVICE_TIMEOUT_MS)),
      internalKey: config.internalApiKey,
      log,
      clock: () => new Date(),
      newId: randomUUID,
      healthTimeoutMs: 1500,
    },
    state,
  );

  const server = app.listen(config.port, () => log.info("claims service listening", { port: config.port }));
  server.on("error", (err) => {
    log.error("server error", { error: err.message });
    process.exit(1);
  });

  const shutdown = (signal: string) => {
    log.info("shutting down", { signal });
    server.close(() => {
      void repo.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err: unknown) => {
  process.stderr.write(`claims service failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
