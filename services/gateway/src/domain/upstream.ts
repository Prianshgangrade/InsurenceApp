// How the proxy treats a downstream response (context/01 sections 3-4, 02 section 1, GWY-012).
//
//  * status < 500                      -> relay status, headers and body bytes untouched (streamed).
//  * 502 / 504 with an ApiError body    -> relay untouched: that is the downstream's own contracted upstream error
//                                          (e.g. Billing "payment committed, activation failed" 502/504, 02 section 5),
//                                          so the client keeps the exact status/code/message the contract defines.
//  * any other 5xx (500, 503, non-JSON) -> 502 UPSTREAM_UNAVAILABLE ("peer 5xx -> 502", 01 section 3 / 02 section 0.2).
import { isApiErrorBody } from "./errors";

export type UpstreamDecision = "relay" | "unavailable";

export function decideServerError(status: number, body: Buffer): UpstreamDecision {
  if (status !== 502 && status !== 504) return "unavailable";
  try {
    return isApiErrorBody(JSON.parse(body.toString("utf8"))) ? "relay" : "unavailable";
  } catch {
    return "unavailable";
  }
}
