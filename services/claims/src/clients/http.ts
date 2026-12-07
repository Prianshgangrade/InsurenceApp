/** Shared outbound HTTP for /internal peer calls (01 §3): headers X-Internal-Key + X-Request-Id only, one
 * timeout covering connect + body, no retries. Failure mapping: unreachable / 5xx / unparseable -> 502
 * UPSTREAM_UNAVAILABLE; timeout -> 504 UPSTREAM_TIMEOUT. Peer 4xx handling is decided by each client. */

import { ApiError, upstreamTimeout, upstreamUnavailable } from "../errors.js";

export interface CallContext {
  requestId: string;
}

export interface PeerOptions {
  baseUrl: string;
  internalKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

export interface PeerResponse {
  status: number;
  body: unknown;
}

export async function callPeer(
  peer: string,
  opts: PeerOptions,
  method: "GET" | "POST",
  path: string,
  ctx: CallContext,
  body?: unknown,
): Promise<PeerResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  const headers: Record<string, string> = {
    "X-Internal-Key": opts.internalKey,
    "X-Request-Id": ctx.requestId,
    Accept: "application/json",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const url = `${opts.baseUrl.replace(/\/+$/, "")}${path}`;
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (res.status >= 500) throw upstreamUnavailable(`${peer} service failed (HTTP ${res.status})`);
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw upstreamUnavailable(`${peer} service returned a non-JSON response`);
      }
    }
    return { status: res.status, body: parsed };
  } catch (err) {
    if (controller.signal.aborted) throw upstreamTimeout(`${peer} service timed out after ${opts.timeoutMs} ms`);
    if (err instanceof ApiError) throw err;
    throw upstreamUnavailable(`${peer} service is unreachable`);
  } finally {
    clearTimeout(timer);
  }
}
