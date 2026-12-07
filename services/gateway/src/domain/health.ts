// Health shapes (context/02 section 0.1 `Health`, section 1 `SystemHealth`).
export type UpDown = "UP" | "DOWN";
export const VERSION = "1.0.0" as const;

export interface Health {
  service: string;
  status: UpDown;
  version: typeof VERSION;
  time: string;
  checks: Record<string, UpDown>;
}

export type SystemServiceName = "gateway" | "policy" | "claims" | "underwriting" | "billing" | "notify";

export interface ServiceHealth {
  name: SystemServiceName;
  port: number;
  status: UpDown;
  latency_ms: number;
}

export interface SystemHealth {
  status: "UP" | "DEGRADED";
  checked_at: string;
  services: ServiceHealth[];
}

/** ISO-8601 UTC with milliseconds and `Z` (CLAUDE.md timestamps). */
export function isoTimestamp(d: Date): string {
  return d.toISOString();
}

/** The gateway has no store, so its own health has no checks and is always UP. */
export function gatewayHealth(now: Date): Health {
  return { service: "gateway", status: "UP", version: VERSION, time: isoTimestamp(now), checks: {} };
}

/** A downstream /health counts as UP only for HTTP 200 with body.status === "UP" (503 = DOWN per 02 section 0.1). */
export function interpretHealthResponse(httpStatus: number, body: unknown): UpDown {
  if (httpStatus !== 200) return "DOWN";
  if (typeof body !== "object" || body === null) return "DOWN";
  return (body as Record<string, unknown>).status === "UP" ? "UP" : "DOWN";
}

/** UP iff every service is UP, else DEGRADED (02 section 1). */
export function aggregateSystemHealth(services: ServiceHealth[], checkedAt: Date): SystemHealth {
  const status = services.every((s) => s.status === "UP") ? "UP" : "DEGRADED";
  return { status, checked_at: isoTimestamp(checkedAt), services };
}
