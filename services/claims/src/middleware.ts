/** Shared request pipeline (outermost first):
 * 1. X-Request-Id: keep a sane incoming id, else generate a UUID; echoed on EVERY response, logged, forwarded.
 * 2. X-Internal-Key guard: every route except GET /health needs X-Internal-Key == INTERNAL_API_KEY, else 401
 *    UNAUTHENTICATED - unknown paths too, so route existence is not leaked (CLAUDE.md "Security & RBAC").
 * 3. JSON body: parsed here, but a malformed body / wrong content type is only *recorded*; handlers raise the
 *    400 after their role check so the 02 §0 check order (401 -> 403 -> 400 -> 422 ...) holds.
 * 4. Fallback 404 + error handler: Express defaults are replaced so only the uniform error shape leaks. */

import { randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import type { ErrorRequestHandler, Request, RequestHandler, Response, NextFunction } from "express";
import { ApiError, errorBody } from "./errors.js";
import type { Logger } from "./logger.js";

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function requestId(log: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get("x-request-id") ?? "";
    const id = REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = id;
    res.setHeader("X-Request-Id", id);
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      log.info("request", {
        request_id: id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        duration_ms: Number((process.hrtime.bigint() - started) / 1000n) / 1000,
      });
    });
    next();
  };
}

function keyMatches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function internalKeyGuard(expected: string): RequestHandler {
  return (req, res, next) => {
    const isHealth = (req.method === "GET" || req.method === "HEAD") && req.path === "/health";
    if (!isHealth && !keyMatches(req.get("x-internal-key") ?? "", expected)) {
      res.status(401).json(errorBody("UNAUTHENTICATED", "Missing or invalid X-Internal-Key"));
      return;
    }
    next();
  };
}

function hasBody(req: Request): boolean {
  const length = req.get("content-length");
  return (length !== undefined && length !== "0") || req.get("transfer-encoding") !== undefined;
}

export function deferredJsonBody(): RequestHandler {
  const parse = express.json({ limit: "64kb", strict: true });
  return (req: Request, res: Response, next: NextFunction) => {
    if (!BODY_METHODS.has(req.method) || !hasBody(req)) return next();
    const contentType = (req.get("content-type") ?? "").toLowerCase();
    if (!/^application\/json\s*(;|$)/.test(contentType)) {
      res.locals.bodyError = "Content-Type must be application/json";
      // Drain the unread body so the connection stays usable.
      req.resume();
      return next();
    }
    parse(req, res, (err?: unknown) => {
      if (err) res.locals.bodyError = "Malformed JSON body";
      else res.locals.body = req.body;
      next();
    });
  };
}

export const notFoundFallback: RequestHandler = (_req, res) => {
  res.status(404).json(errorBody("NOT_FOUND", "Route not found"));
};

export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof ApiError) {
      res.status(err.status).json(errorBody(err.code, err.message, err.details));
      return;
    }
    const type = (err as { type?: string } | null)?.type;
    if (type === "entity.parse.failed" || type === "entity.too.large" || type === "encoding.unsupported") {
      res.status(400).json(errorBody("BAD_REQUEST", "Malformed request body"));
      return;
    }
    log.error("unhandled error", {
      request_id: res.locals.requestId,
      method: req.method,
      path: req.path,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    res.status(500).json(errorBody("INTERNAL_ERROR", "Internal server error"));
  };
}
