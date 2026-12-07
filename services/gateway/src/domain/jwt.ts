// JWT issue/verify (context/02 section 1): HS256 only, claims exactly { sub, role, email, iat, exp }.
import jwt from "jsonwebtoken";
import { z } from "zod";
import { ROLES, type PublicUser, type Role } from "./types";

export interface AccessTokenClaims {
  sub: string;
  role: Role;
  email: string;
  iat: number;
  exp: number;
}

export type VerifyFailure = "missing" | "malformed" | "expired" | "invalid";
export type VerifyResult = { ok: true; claims: AccessTokenClaims } | { ok: false; reason: VerifyFailure };

const ALGORITHM = "HS256" as const;

const claimsSchema = z.object({
  sub: z.string().uuid(),
  role: z.enum(ROLES),
  email: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
});

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export function signAccessToken(user: PublicUser, secret: string, ttlSeconds: number, now: number = nowSeconds()): string {
  return jwt.sign({ sub: user.id, role: user.role, email: user.email, iat: now }, secret, {
    algorithm: ALGORITHM,
    expiresIn: ttlSeconds,
  });
}

/** `Authorization: Bearer <token>` -> token; anything else (absent, other scheme, empty) -> null. */
export function extractBearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer[ ]+([^\s]+)\s*$/i.exec(header);
  return m ? m[1] : null;
}

/**
 * Verifies signature (HS256 only: `alg=none` and every other algorithm are rejected), expiry (no clock tolerance)
 * and the claim shape. Never throws.
 */
export function verifyAccessToken(token: string | null, secret: string, now: number = nowSeconds()): VerifyResult {
  if (!token) return { ok: false, reason: "missing" };
  if (token.split(".").length !== 3) return { ok: false, reason: "malformed" };
  let payload: unknown;
  try {
    payload = jwt.verify(token, secret, { algorithms: [ALGORITHM], clockTimestamp: now });
  } catch (e) {
    if (e instanceof jwt.TokenExpiredError) return { ok: false, reason: "expired" };
    return { ok: false, reason: "invalid" };
  }
  const parsed = claimsSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  return { ok: true, claims: parsed.data };
}
