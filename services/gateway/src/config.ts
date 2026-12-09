// Gateway configuration from the environment (context/01 section 7). Fails fast with every problem listed.
import path from "node:path";
import { AGENTS_PORT, PROFILE_PORT, RAG_PORT, SECURITY_PORT, SERVICE_NAMES, SERVICE_PORTS, type ProxyTarget } from "./domain/types";
import { LOG_LEVELS, type LogLevel } from "./logger";

export interface Config {
  port: number;
  internalApiKey: string;
  logLevel: LogLevel;
  jwtSecret: string;
  jwtExpiresInSeconds: number;
  corsOrigin: string;
  seedUsersFile: string;
  services: Record<ProxyTarget, string>;
  /** gateway -> service proxy timeout (01 section 3). */
  proxyTimeoutMs: number;
  /** gateway -> agents proxy timeout: an agent turn makes several model and tool calls (01 section 3). */
  agentsProxyTimeoutMs: number;
  /** per-service /health probe timeout for /system/health (01 section 4). */
  healthTimeoutMs: number;
  /** calls to Notify (01 section 3). */
  notifyTimeoutMs: number;
  /** the ban check against Security, call M (01 sections 3-4). */
  securityTimeoutMs: number;
}

export const PROXY_TIMEOUT_MS = 10_000;
export const AGENTS_PROXY_TIMEOUT_MS = 30_000;
export const HEALTH_TIMEOUT_MS = 2_000;
export const NOTIFY_TIMEOUT_MS = 2_000;
export const SECURITY_TIMEOUT_MS = 2_000;
export const MIN_JWT_SECRET_LENGTH = 32; // HS256 key should be >= 256 bits

const SERVICE_URL_VARS: Readonly<Record<ProxyTarget, string>> = {
  policy: "POLICY_SERVICE_URL",
  claims: "CLAIMS_SERVICE_URL",
  underwriting: "UNDERWRITING_SERVICE_URL",
  billing: "BILLING_SERVICE_URL",
  notify: "NOTIFY_SERVICE_URL",
  rag: "RAG_SERVICE_URL",
  profile: "PROFILE_SERVICE_URL",
  security: "SECURITY_SERVICE_URL",
  agents: "AGENTS_SERVICE_URL",
};

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid gateway configuration:\n  - ${problems.join("\n  - ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

type Env = Readonly<Record<string, string | undefined>>;

function intVar(env: Env, name: string, def: number, min: number, max: number, problems: string[]): number {
  const raw = env[name];
  if (raw === undefined) return def;
  const n = Number(raw.trim());
  if (raw.trim() === "" || !Number.isInteger(n) || n < min || n > max) {
    problems.push(`${name} must be an integer in ${min}..${max} (got ${JSON.stringify(raw)})`);
    return def;
  }
  return n;
}

function urlVar(env: Env, name: string, def: string, problems: string[]): string {
  const raw = env[name];
  if (raw === undefined) return def;
  const v = raw.trim();
  try {
    const u = new URL(v);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.search || u.hash || u.username) throw new Error();
    return v.replace(/\/+$/, "");
  } catch {
    problems.push(`${name} must be an http(s) base URL like http://localhost:8001 (got ${JSON.stringify(raw)})`);
    return def;
  }
}

/**
 * Required: JWT_SECRET (>= 32 chars), INTERNAL_API_KEY. Optional with defaults: PORT=8000, LOG_LEVEL=info,
 * JWT_EXPIRES_IN_SECONDS=3600, CORS_ORIGIN=http://localhost:5173, SEED_USERS_FILE=./seed/users.json, and the
 * *_SERVICE_URL (policy, claims, underwriting, billing, notify, rag, profile, security, agents; default http://localhost:<port>, 01 section 7). A variable that is set but invalid (including
 * empty) is an error, never silently defaulted. Relative SEED_USERS_FILE resolves against `baseDir`.
 */
export function loadConfig(env: Env, baseDir: string = process.cwd()): Config {
  const problems: string[] = [];

  const jwtSecret = env.JWT_SECRET ?? "";
  if (jwtSecret.length === 0) problems.push("JWT_SECRET is required");
  else if (jwtSecret.length < MIN_JWT_SECRET_LENGTH)
    problems.push(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters`);

  const internalApiKey = env.INTERNAL_API_KEY ?? "";
  if (internalApiKey.trim().length === 0) problems.push("INTERNAL_API_KEY is required");

  const port = intVar(env, "PORT", 8000, 1, 65535, problems);
  const jwtExpiresInSeconds = intVar(env, "JWT_EXPIRES_IN_SECONDS", 3600, 1, 86_400 * 30, problems);

  let logLevel: LogLevel = "info";
  if (env.LOG_LEVEL !== undefined) {
    const lv = env.LOG_LEVEL.trim().toLowerCase();
    if ((LOG_LEVELS as readonly string[]).includes(lv)) logLevel = lv as LogLevel;
    else problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join("|")} (got ${JSON.stringify(env.LOG_LEVEL)})`);
  }

  let corsOrigin = "http://localhost:5173";
  if (env.CORS_ORIGIN !== undefined) {
    const v = env.CORS_ORIGIN.trim();
    let ok = false;
    try {
      ok = new URL(v).origin === v;
    } catch {
      ok = false;
    }
    if (ok) corsOrigin = v;
    else problems.push(`CORS_ORIGIN must be a single origin like http://localhost:5173 (got ${JSON.stringify(env.CORS_ORIGIN)})`);
  }

  let seedUsersFile = path.resolve(baseDir, "seed/users.json");
  if (env.SEED_USERS_FILE !== undefined) {
    if (env.SEED_USERS_FILE.trim() === "") problems.push("SEED_USERS_FILE must not be empty");
    else seedUsersFile = path.resolve(baseDir, env.SEED_USERS_FILE.trim());
  }

  const services = {} as Record<ProxyTarget, string>;
  for (const svc of SERVICE_NAMES) {
    services[svc] = urlVar(env, SERVICE_URL_VARS[svc], `http://localhost:${SERVICE_PORTS[svc]}`, problems);
  }
  services.rag = urlVar(env, SERVICE_URL_VARS.rag, `http://localhost:${RAG_PORT}`, problems);
  services.profile = urlVar(env, SERVICE_URL_VARS.profile, `http://localhost:${PROFILE_PORT}`, problems);
  services.security = urlVar(env, SERVICE_URL_VARS.security, `http://localhost:${SECURITY_PORT}`, problems);
  services.agents = urlVar(env, SERVICE_URL_VARS.agents, `http://localhost:${AGENTS_PORT}`, problems);

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    port,
    internalApiKey,
    logLevel,
    jwtSecret,
    jwtExpiresInSeconds,
    corsOrigin,
    seedUsersFile,
    services,
    proxyTimeoutMs: PROXY_TIMEOUT_MS,
    agentsProxyTimeoutMs: AGENTS_PROXY_TIMEOUT_MS,
    healthTimeoutMs: HEALTH_TIMEOUT_MS,
    notifyTimeoutMs: NOTIFY_TIMEOUT_MS,
    securityTimeoutMs: SECURITY_TIMEOUT_MS,
  };
}
