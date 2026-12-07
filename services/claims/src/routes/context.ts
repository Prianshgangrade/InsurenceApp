/** Per-request helpers: caller identity (gateway-injected headers), role guard, deferred JSON body, request id. */

import type { Request, Response } from "express";
import { badRequest, forbidden, unauthenticated } from "../errors.js";
import type { Role } from "../domain/types.js";
import type { CallContext } from "../clients/http.js";
import { UUID_RE } from "./validation.js";

export interface CurrentUser {
  id: string;
  role: Role;
}

/** X-User-Id / X-User-Role injected by the gateway after JWT verification. Missing or malformed -> 401. */
export function currentUser(req: Request): CurrentUser {
  const id = req.get("x-user-id") ?? "";
  const role = req.get("x-user-role") ?? "";
  if (!UUID_RE.test(id) || (role !== "CLIENT" && role !== "ADMIN")) {
    throw unauthenticated("Missing or invalid user identity");
  }
  return { id, role };
}

/** Wrong role -> 403 FORBIDDEN (04 §5). */
export function requireRole(user: CurrentUser, ...roles: Role[]): CurrentUser {
  if (!roles.includes(user.role)) throw forbidden(`This action requires role ${roles.join(" or ")}`);
  return user;
}

/** The JSON body, parsed up-front but with its failure deferred so the check order 401 -> 403 -> 400 holds
 * (02 §0). An absent body reads as {}. */
export function readBody(_req: Request, res: Response): unknown {
  const failure = res.locals.bodyError as string | undefined;
  if (failure) throw badRequest(failure);
  return res.locals.body ?? {};
}

export function callContext(res: Response): CallContext {
  return { requestId: res.locals.requestId as string };
}
