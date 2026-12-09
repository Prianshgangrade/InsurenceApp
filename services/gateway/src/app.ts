// App factory: everything external (config, user directory, Notify client, health probe, clock, logger) is injected.
import express, { type Express, type RequestHandler } from "express";
import { probeHealth, type HealthProbe } from "./clients/healthProbe";
import type { NotifyClient } from "./clients/notifyClient";
import { createHttpStandingClient, type StandingClient } from "./clients/securityClient";
import type { Config } from "./config";
import { splitTarget } from "./domain/paths";
import { silentLogger, type Logger } from "./logger";
import type { UserDirectory } from "./repo/userDirectory";
import { loginHandler, meHandler } from "./routes/auth";
import {
  accessLogMiddleware,
  authenticateMiddleware,
  banCheckMiddleware,
  blockInternalMiddleware,
  corsMiddleware,
  errorMiddleware,
  locals,
  preflightMiddleware,
  requestIdMiddleware,
  roleGuardMiddleware,
  stripIdentityMiddleware,
} from "./routes/pipeline";
import { proxyHandler } from "./routes/proxy";
import { healthHandler, systemHealthHandler } from "./routes/system";

export interface AppDeps {
  config: Config;
  users: UserDirectory;
  notify: NotifyClient;
  /** The ban check (call M). Default: an HTTP client against config.services.security, fail-open. */
  standing?: StandingClient;
  logger?: Logger;
  healthProbe?: HealthProbe;
  now?: () => Date;
}

export function createApp(deps: AppDeps): Express {
  const { config, users, notify } = deps;
  const logger = deps.logger ?? silentLogger;
  const now = deps.now ?? (() => new Date());
  const standing =
    deps.standing ??
    createHttpStandingClient({
      baseUrl: config.services.security,
      internalApiKey: config.internalApiKey,
      timeoutMs: config.securityTimeoutMs,
      logger,
    });

  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);

  // 1. request id, access log, CORS headers
  app.use(requestIdMiddleware());
  app.use(accessLogMiddleware(logger));
  app.use(corsMiddleware(config.corsOrigin));
  // 2. any path containing /internal -> 404, for every method, before auth
  app.use(blockInternalMiddleware());
  app.use(preflightMiddleware(config.corsOrigin));
  // unauthenticated liveness of the gateway itself (exact path, not under /api/v1)
  const health = healthHandler(now);
  app.use((req, res, next) => {
    if ((req.method === "GET" || req.method === "HEAD") && splitTarget(req.originalUrl).path === "/health") {
      void health(req, res, next);
      return;
    }
    next();
  });
  // 3-5. strip spoofable headers, verify JWT, table-driven role guard (404 unknown / 403 wrong role)
  app.use(stripIdentityMiddleware());
  app.use(authenticateMiddleware(config.jwtSecret, users));
  app.use(roleGuardMiddleware());
  // 5b. ban check for a CLIENT on the four AI routes (call M, fail-open); runs before the body is read or proxied
  app.use(banCheckMiddleware(standing));

  // 6. gateway-owned routes
  const gatewayRoutes: Record<string, RequestHandler> = {
    "POST /auth/login": loginHandler({
      users,
      notify,
      jwtSecret: config.jwtSecret,
      jwtExpiresInSeconds: config.jwtExpiresInSeconds,
    }),
    "GET /auth/me": meHandler(),
    "GET /system/health": systemHealthHandler({
      gatewayPort: config.port,
      services: config.services,
      timeoutMs: config.healthTimeoutMs,
      probe: deps.healthProbe ?? probeHealth,
      now,
    }),
  };
  app.use((req, res, next) => {
    const route = locals(res).route;
    if (route?.target !== "gateway") return next();
    const handler = gatewayRoutes[`${route.method} ${route.pattern}`];
    if (!handler) return next(new Error(`no handler for gateway route ${route.method} ${route.pattern}`));
    // invoked by us, not by the router, so forward async rejections to the error middleware explicitly
    Promise.resolve(handler(req, res, next)).catch(next);
  });

  // 7. everything else in the table is proxied to its owning service
  app.use(
    proxyHandler({
      services: config.services,
      internalApiKey: config.internalApiKey,
      timeoutMs: config.proxyTimeoutMs,
      targetTimeoutsMs: { agents: config.agentsProxyTimeoutMs },
      logger,
    }),
  );

  app.use(errorMiddleware(logger));
  return app;
}
