// Entry point: load env (+ optional .env), validate config, load seed users, listen on PORT. Fails fast.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { createApp } from "./app";
import { createHttpNotifyClient } from "./clients/notifyClient";
import { ConfigError, loadConfig } from "./config";
import { createLogger } from "./logger";
import { loadUserDirectory, UserDirectoryError } from "./repo/userDirectory";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Loads services/gateway/.env if present; variables already set in the environment win. */
function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  const parsed = parseEnv(fs.readFileSync(file, "utf8"));
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined && v !== undefined) process.env[k] = v;
  }
}

function main(): void {
  loadDotEnv(path.join(PACKAGE_ROOT, ".env"));
  let config;
  let users;
  try {
    config = loadConfig(process.env, PACKAGE_ROOT);
    users = loadUserDirectory(config.seedUsersFile);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof UserDirectoryError) {
      process.stderr.write(`gateway: ${e.message}\n`);
      process.exit(1);
    }
    throw e;
  }
  const logger = createLogger(config.logLevel);
  const notify = createHttpNotifyClient({
    baseUrl: config.services.notify,
    internalApiKey: config.internalApiKey,
    timeoutMs: config.notifyTimeoutMs,
    logger,
  });
  const app = createApp({ config, users, notify, logger });
  const server = app.listen(config.port, () => {
    logger.info("gateway listening", { port: config.port, users: users.size, services: config.services });
  });
  server.on("error", (err) => {
    logger.error("server error", { error: err.message });
    process.exit(1);
  });
  const shutdown = () => {
    logger.info("shutting down");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
