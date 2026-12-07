// Gateway -> Security `GET /internal/users/{id}/standing` (call M, context/01 section 4): the ban check.
// FAIL-OPEN: 2 s timeout, no caching; only an explicit `{status: "BANNED"}` answer blocks. Unreachable, timeout, 5xx,
// any other status code or a malformed body -> logged (request id only) and the request goes on. Never throws.
import type { Logger } from "../logger";

export interface StandingClient {
  /** True only when Security answers 200 with status BANNED. Resolves false in every other case. */
  isBanned(userId: string, requestId: string): Promise<boolean>;
}

export interface HttpStandingClientOptions {
  baseUrl: string;
  internalApiKey: string;
  timeoutMs: number;
  logger: Logger;
}

export function createHttpStandingClient(opts: HttpStandingClientOptions): StandingClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  return {
    async isBanned(userId, requestId) {
      try {
        const res = await fetch(`${base}/internal/users/${encodeURIComponent(userId)}/standing`, {
          method: "GET",
          // Internal calls carry X-Internal-Key and X-Request-Id only (01 section 3).
          headers: { "X-Internal-Key": opts.internalApiKey, "X-Request-Id": requestId },
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
        if (res.status !== 200) {
          await res.arrayBuffer().catch(() => undefined);
          opts.logger.warn("ban check skipped: security answered an unexpected status", { request_id: requestId, status: res.status });
          return false;
        }
        const body: unknown = await res.json().catch(() => null);
        const status = typeof body === "object" && body !== null ? (body as Record<string, unknown>).status : undefined;
        if (status === "BANNED") return true;
        if (status !== "ACTIVE") opts.logger.warn("ban check skipped: security answer not understood", { request_id: requestId });
        return false;
      } catch (e) {
        const err = e as Error;
        opts.logger.warn("ban check skipped: security not reachable", {
          request_id: requestId,
          reason: err.name === "TimeoutError" ? "timeout" : err.message,
        });
        return false;
      }
    },
  };
}

/** Used when no ban check is wanted: nobody is banned. */
export const noopStandingClient: StandingClient = { isBanned: async () => false };
