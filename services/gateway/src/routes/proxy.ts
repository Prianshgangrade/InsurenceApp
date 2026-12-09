// Dispatch of proxied routes: inject verified identity and forward to the owning service (context/02 section 1).
import type { RequestHandler } from "express";
import { proxyRequest } from "../clients/proxy";
import { errorBody } from "../domain/errors";
import type { ProxyTarget } from "../domain/types";
import type { Logger } from "../logger";
import { locals } from "./pipeline";

export interface ProxyDeps {
  services: Record<ProxyTarget, string>;
  internalApiKey: string;
  timeoutMs: number;
  /** Per-target overrides of `timeoutMs` (agents: 30 s, 01 section 3). */
  targetTimeoutsMs?: Partial<Record<ProxyTarget, number>>;
  logger: Logger;
}

export function proxyHandler(deps: ProxyDeps): RequestHandler {
  return async (req, res, next) => {
    const l = locals(res);
    const route = l.route;
    if (!route || route.target === "gateway" || !l.user || l.servicePath === undefined) return next();
    const service = route.target;
    await proxyRequest(
      req,
      res,
      { baseUrl: deps.services[service], pathAndQuery: `${l.servicePath}${l.query ?? ""}` },
      {
        timeoutMs: deps.targetTimeoutsMs?.[service] ?? deps.timeoutMs,
        inject: {
          "x-user-id": l.user.id,
          "x-user-role": l.user.role,
          "x-internal-key": deps.internalApiKey,
          "x-request-id": l.requestId,
        },
        onFailure: (failure, detail) => {
          deps.logger.warn("upstream failure", { request_id: l.requestId, service, failure, detail });
          const message =
            failure === "UPSTREAM_TIMEOUT"
              ? `The ${service} service did not respond in time`
              : `The ${service} service is unavailable`;
          res.status(failure === "UPSTREAM_TIMEOUT" ? 504 : 502).json(errorBody(failure, message));
        },
      },
    );
  };
}
