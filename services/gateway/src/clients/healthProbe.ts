// Probes a service's unauthenticated `GET /health` for /system/health (2 s each, context/01 section 4).
import { interpretHealthResponse, type UpDown } from "../domain/health";

export interface ProbeResult {
  status: UpDown;
  latency_ms: number;
}

export type HealthProbe = (baseUrl: string, timeoutMs: number, requestId: string) => Promise<ProbeResult>;

export const probeHealth: HealthProbe = async (baseUrl, timeoutMs, requestId) => {
  const started = performance.now();
  let status: UpDown = "DOWN";
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/health`, {
      headers: { "X-Request-Id": requestId },
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    status = interpretHealthResponse(res.status, body);
  } catch {
    status = "DOWN"; // unreachable, timed out, or connection reset
  }
  return { status, latency_ms: Math.max(0, Math.round(performance.now() - started)) };
};
