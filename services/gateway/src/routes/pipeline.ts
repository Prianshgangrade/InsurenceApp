// Gateway pipeline (context/02 section 1, in order):
//   X-Request-Id -> 404 for any `/internal` path -> strip inbound identity headers -> verify JWT (all routes except
//   POST /auth/login and GET /health) -> role guard (table-driven, domain/rbac.ts) -> ban check (CLIENT, the seven AI
//   routes, call M, fail-open) -> inject identity -> dispatch.
// CORS headers are attached right after the request id so every response (errors included) carries them.
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { StandingClient } from "../clients/securityClient";
import { HttpError } from "../domain/errors";
import { extractBearer, verifyAccessToken } from "../domain/jwt";
import { API_PREFIX, containsInternal, pathSegments, splitTarget, stripApiPrefix } from "../domain/paths";
import { isRoleAllowed, resolveRoute, type RouteDef } from "../domain/rbac";
import { normalizeRequestId } from "../domain/requestId";
import type { UserRecord } from "../domain/types";
import type { Logger } from "../logger";
import type { UserDirectory } from "../repo/userDirectory";

export interface GatewayLocals {
  requestId: string;
  user?: UserRecord;
  route?: RouteDef;
  /** Raw service-local path (public path minus `/api/v1`), never re-encoded. */
  servicePath?: string;
  /** Raw query string including `?`, or "". */
  query?: string;
}

export const locals = (res: Response): GatewayLocals => res.locals as GatewayLocals;

export const LOGIN_PATH = `${API_PREFIX}/auth/login`;
const IDENTITY_HEADERS = ["x-user-id", "x-user-role", "x-internal-key"] as const;

export function requestIdMiddleware(): RequestHandler {
  return (req, res, next) => {
    const id = normalizeRequestId(req.headers["x-request-id"]);
    locals(res).requestId = id;
    res.setHeader("X-Request-Id", id);
    next();
  };
}

export function accessLogMiddleware(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = performance.now();
    const path = splitTarget(req.originalUrl).path; // no query string, no headers: nothing secret is logged
    res.on("close", () => {
      logger.info("request", {
        request_id: locals(res).requestId,
        method: req.method,
        path,
        status: res.statusCode,
        duration_ms: Math.round(performance.now() - started),
        user_id: locals(res).user?.id,
        aborted: !res.writableFinished || undefined,
      });
    });
    next();
  };
}

export const CORS_ALLOW_METHODS = "GET, POST, PUT, OPTIONS";
export const CORS_ALLOW_HEADERS = "Authorization, Content-Type, X-Request-Id";

/** CORS for exactly one origin (01 section 3). Other origins get no CORS headers at all. */
export function corsMiddleware(allowedOrigin: string): RequestHandler {
  return (req, res, next) => {
    res.append("Vary", "Origin");
    if (req.headers.origin === allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      res.setHeader("Access-Control-Expose-Headers", "X-Request-Id");
    }
    next();
  };
}

/** Answers CORS preflights (OPTIONS + Access-Control-Request-Method) before auth; runs after the /internal block. */
export function preflightMiddleware(allowedOrigin: string): RequestHandler {
  return (req, res, next) => {
    if (req.method !== "OPTIONS" || req.headers["access-control-request-method"] === undefined) return next();
    if (req.headers.origin === allowedOrigin) {
      res.setHeader("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
      res.setHeader("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
      res.setHeader("Access-Control-Max-Age", "600");
    }
    res.status(204).end();
  };
}

export function blockInternalMiddleware(): RequestHandler {
  return (req, _res, next) => {
    if (containsInternal(splitTarget(req.originalUrl).path)) return next(new HttpError("NOT_FOUND", "Route not found"));
    next();
  };
}

/** Client-sent identity/trust headers are never believed (CLAUDE.md Security & RBAC). */
export function stripIdentityMiddleware(): RequestHandler {
  return (req, _res, next) => {
    for (const h of IDENTITY_HEADERS) delete req.headers[h];
    next();
  };
}

export function isLoginRequest(req: Request): boolean {
  return req.method === "POST" && splitTarget(req.originalUrl).path === LOGIN_PATH;
}

export function authenticateMiddleware(secret: string, users: UserDirectory): RequestHandler {
  return (req, res, next) => {
    if (isLoginRequest(req)) return next();
    const header = req.headers.authorization;
    const result = verifyAccessToken(extractBearer(header), secret);
    if (!result.ok) {
      const msg = result.reason === "missing" ? "Missing bearer token" : result.reason === "expired" ? "Token expired" : "Invalid token";
      return next(new HttpError("UNAUTHENTICATED", msg));
    }
    const user = users.findById(result.claims.sub);
    if (!user || user.role !== result.claims.role) return next(new HttpError("UNAUTHENTICATED", "Invalid token"));
    locals(res).user = user;
    next();
  };
}

/** Resolves the route from the table: unknown -> 404 NOT_FOUND; role not allowed -> 403 FORBIDDEN. */
export function roleGuardMiddleware(): RequestHandler {
  return (req, res, next) => {
    const { path, query } = splitTarget(req.originalUrl);
    const servicePath = stripApiPrefix(path);
    const segments = servicePath === null ? null : pathSegments(servicePath);
    const route = segments === null ? null : resolveRoute(req.method, segments);
    if (!route || servicePath === null) return next(new HttpError("NOT_FOUND", "Route not found"));
    if (!isRoleAllowed(route, locals(res).user?.role)) {
      return next(new HttpError("FORBIDDEN", "You do not have permission to perform this action"));
    }
    const l = locals(res);
    l.route = route;
    l.servicePath = servicePath;
    l.query = query;
    next();
  };
}

export const BANNED_MESSAGE = "Your access to the assistant and to filing claims has been suspended. Please contact support.";

/**
 * Ban check (02 section 1, 04 section 9): only for CLIENT requests to routes flagged `banCheck` in the route table.
 * Asks Security (call M) with the verified user id; BANNED -> 403 FORBIDDEN. It never reads the request body, and the
 * client itself is fail-open, so trouble in Security can never block a request.
 */
export function banCheckMiddleware(standing: StandingClient): RequestHandler {
  return async (_req, res, next) => {
    const l = locals(res);
    if (!l.route?.banCheck || l.user?.role !== "CLIENT") return next();
    let banned = false;
    try {
      banned = await standing.isBanned(l.user.id, l.requestId);
    } catch {
      banned = false; // an injected client must not break the contract: fail open
    }
    if (banned) return next(new HttpError("FORBIDDEN", BANNED_MESSAGE));
    next();
  };
}

/** Last middleware: uniform error envelope for everything (no Express default bodies, no stack traces). */
export function errorMiddleware(logger: Logger) {
  return (err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
    let e: HttpError;
    if (err instanceof HttpError) {
      e = err;
    } else if (isBodyParserError(err)) {
      e = new HttpError("BAD_REQUEST", "Request body must be valid JSON");
    } else {
      logger.error("unhandled error", { request_id: locals(res).requestId, error: err instanceof Error ? err.message : String(err) });
      e = new HttpError("INTERNAL_ERROR", "Internal server error");
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(e.status).json(e.toBody());
  };
}

function isBodyParserError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const t = (err as { type?: unknown }).type;
  return typeof t === "string" && /^(entity\.|encoding\.|charset\.|request\.)/.test(t);
}
