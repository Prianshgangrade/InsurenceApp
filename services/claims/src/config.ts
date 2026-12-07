/** Environment (01 §7): claims gets PORT, INTERNAL_API_KEY, LOG_LEVEL, CLAIMS_MONGO_URL and the URLs of the four
 * peers it calls (Policy, Billing, Notify, Rag). Peer URLs default to http://localhost:<port> (01 §2). */

import { existsSync } from "node:fs";
import { parseLogLevel } from "./logger.js";
import type { LogLevel } from "./logger.js";

export interface Config {
  port: number;
  internalApiKey: string;
  logLevel: LogLevel;
  mongoUrl: string;
  policyUrl: string;
  billingUrl: string;
  notifyUrl: string;
  ragUrl: string;
}

/** Loads ./.env if present (real environment variables win), then validates. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, envFile = ".env"): Config {
  if (env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);
  const missing = ["INTERNAL_API_KEY", "CLAIMS_MONGO_URL"].filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`missing required environment variable(s): ${missing.join(", ")}`);
  const port = Number(env.PORT ?? 8002);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid PORT: ${env.PORT}`);
  return {
    port,
    internalApiKey: env.INTERNAL_API_KEY as string,
    logLevel: parseLogLevel(env.LOG_LEVEL),
    mongoUrl: env.CLAIMS_MONGO_URL as string,
    policyUrl: env.POLICY_SERVICE_URL || "http://localhost:8001",
    billingUrl: env.BILLING_SERVICE_URL || "http://localhost:8004",
    notifyUrl: env.NOTIFY_SERVICE_URL || "http://localhost:8005",
    ragUrl: env.RAG_SERVICE_URL || "http://localhost:8006",
  };
}
