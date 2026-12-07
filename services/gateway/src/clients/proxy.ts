// Streaming reverse proxy for public routes (context/02 section 1 last pipeline steps; 01 sections 3-4).
// The request body is piped byte-for-byte (never parsed); the response status/headers/body are relayed untouched,
// except: hop-by-hop headers, downstream CORS headers and X-Request-Id are replaced by the gateway's own, and a
// downstream 5xx is handled per domain/upstream.ts. Connection failure -> 502, no response headers in time -> 504.
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import https from "node:https";
import { decideServerError } from "../domain/upstream";

export type UpstreamFailure = "UPSTREAM_UNAVAILABLE" | "UPSTREAM_TIMEOUT";

export interface ProxyTarget {
  /** Service base URL, e.g. http://localhost:8001 */
  baseUrl: string;
  /** Service-local path + raw query, e.g. /policies?page=2 */
  pathAndQuery: string;
}

export interface ProxyOptions {
  timeoutMs: number;
  /** Headers set by the gateway (identity, internal key, request id); they override anything inbound. */
  inject: Record<string, string>;
  onFailure: (failure: UpstreamFailure, detail: string) => void;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Inbound headers that never reach a downstream service. */
const DROP_REQUEST = new Set(["host", "authorization", "x-user-id", "x-user-role", "x-internal-key", "x-request-id"]);

const MAX_ERROR_BODY = 64 * 1024;

function connectionTokens(h: IncomingHttpHeaders): Set<string> {
  const v = h.connection;
  const s = Array.isArray(v) ? v.join(",") : (v ?? "");
  return new Set(s.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
}

export function buildUpstreamHeaders(inbound: IncomingHttpHeaders, inject: Record<string, string>): OutgoingHttpHeaders {
  const extraHop = connectionTokens(inbound);
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(inbound)) {
    const key = k.toLowerCase();
    if (v === undefined || DROP_REQUEST.has(key) || HOP_BY_HOP.has(key) || extraHop.has(key)) continue;
    out[key] = v;
  }
  // Keep the framing the client used (we stream the body as-is).
  if (inbound["transfer-encoding"] !== undefined && inbound["content-length"] === undefined) {
    out["transfer-encoding"] = "chunked";
  }
  for (const [k, v] of Object.entries(inject)) out[k.toLowerCase()] = v;
  return out;
}

export function filterResponseHeaders(upstream: IncomingHttpHeaders): OutgoingHttpHeaders {
  const extraHop = connectionTokens(upstream);
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(upstream)) {
    const key = k.toLowerCase();
    if (v === undefined || HOP_BY_HOP.has(key) || extraHop.has(key)) continue;
    if (key === "x-request-id" || key.startsWith("access-control-")) continue;
    out[key] = v;
  }
  return out;
}

/** Proxies one request. Resolves when the exchange is over (successfully or not); never rejects. */
export function proxyRequest(req: IncomingMessage, res: ServerResponse, target: ProxyTarget, opts: ProxyOptions): Promise<void> {
  return new Promise<void>((resolve) => {
    const base = new URL(target.baseUrl);
    const basePath = base.pathname.replace(/\/+$/, "");
    const mod = base.protocol === "https:" ? https : http;
    let timedOut = false;
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    const fail = (failure: UpstreamFailure, detail: string) => {
      if (done) return; // a late error (e.g. write-after-destroy from the body pipe) must not touch the response
      if (res.headersSent) {
        res.destroy();
      } else {
        opts.onFailure(failure, detail);
      }
      req.resume(); // drain whatever is left of the client body
      finish();
    };

    const upstreamReq = mod.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (base.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: `${basePath}${target.pathAndQuery}`,
      headers: { ...buildUpstreamHeaders(req.headers, opts.inject), host: base.host },
    });

    const timer = setTimeout(() => {
      timedOut = true;
      upstreamReq.destroy(new Error(`no response within ${opts.timeoutMs} ms`));
    }, opts.timeoutMs);

    upstreamReq.on("response", (up) => {
      clearTimeout(timer);
      const status = up.statusCode ?? 502;
      if (status >= 500) {
        const chunks: Buffer[] = [];
        let size = 0;
        up.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= MAX_ERROR_BODY) chunks.push(c);
        });
        up.on("error", () => fail("UPSTREAM_UNAVAILABLE", "error reading downstream 5xx body"));
        up.on("end", () => {
          const body = Buffer.concat(chunks);
          if (size <= MAX_ERROR_BODY && decideServerError(status, body) === "relay") {
            const headers = filterResponseHeaders(up.headers);
            headers["content-length"] = String(body.length);
            res.writeHead(status, headers);
            res.end(body);
            finish();
          } else {
            fail("UPSTREAM_UNAVAILABLE", `downstream answered ${status}`);
          }
        });
        return;
      }
      res.writeHead(status, filterResponseHeaders(up.headers));
      up.pipe(res);
      up.on("error", () => {
        res.destroy();
        finish();
      });
      up.on("end", finish);
    });

    upstreamReq.on("error", (err) => {
      clearTimeout(timer);
      if (timedOut) fail("UPSTREAM_TIMEOUT", err.message);
      else fail("UPSTREAM_UNAVAILABLE", err.message);
    });

    // Client went away before we answered: stop the downstream call too.
    res.on("close", () => {
      if (!res.writableFinished) {
        clearTimeout(timer);
        upstreamReq.destroy();
        finish();
      }
    });

    req.pipe(upstreamReq);
  });
}
