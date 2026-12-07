// Gateway-owned auth routes (context/02 section 1): POST /auth/login, GET /auth/me.
import bcrypt from "bcryptjs";
import express, { type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { NotifyClient } from "../clients/notifyClient";
import { HttpError, type FieldIssue } from "../domain/errors";
import { loginFailedEvent, loginSucceededEvent } from "../domain/events";
import { signAccessToken } from "../domain/jwt";
import { toPublicUser } from "../domain/types";
import type { UserDirectory } from "../repo/userDirectory";
import { locals } from "./pipeline";

const loginSchema = z
  .object({
    email: z
      .string({ required_error: "is required", invalid_type_error: "must be a string" })
      .email("must be a valid email address"),
    password: z
      .string({ required_error: "is required", invalid_type_error: "must be a string" })
      .min(1, "must be 1..128 characters")
      .max(128, "must be 1..128 characters"),
  })
  .strict();

/** Same message for unknown email and wrong password (02 section 1). */
export const INVALID_CREDENTIALS_MESSAGE = "Invalid email or password";

// bcrypt hash of a random string: compared against when the email is unknown so both failures cost the same time.
const DUMMY_HASH = "$2b$10$49XAVdS8Gu9XFTOD5tEKveL79OONcvksD7s1.eE6JIAsJ74yr4/Pu";

const jsonParser = express.json({ limit: "16kb", strict: true, type: "application/json" });

function parseJsonBody(req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => jsonParser(req, res, (err?: unknown) => (err ? reject(err) : resolve())));
}

export function zodIssuesToDetails(error: z.ZodError): FieldIssue[] {
  const out: FieldIssue[] = [];
  for (const i of error.issues) {
    if (i.code === "unrecognized_keys") {
      for (const k of i.keys) out.push({ field: k, issue: "unknown field" });
    } else {
      out.push({ field: i.path.join(".") || "body", issue: i.message });
    }
  }
  return out;
}

export interface AuthDeps {
  users: UserDirectory;
  notify: NotifyClient;
  jwtSecret: string;
  jwtExpiresInSeconds: number;
}

export function loginHandler(deps: AuthDeps): RequestHandler {
  return async (req, res) => {
    if (!req.is("application/json")) {
      throw new HttpError("BAD_REQUEST", "Request body must be JSON (Content-Type: application/json)");
    }
    await parseJsonBody(req, res);
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError("VALIDATION_ERROR", "Request validation failed", zodIssuesToDetails(parsed.error));
    }
    const { email, password } = parsed.data;
    const requestId = locals(res).requestId;
    const user = deps.users.findByEmail(email);
    const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) {
      res.status(401).json(new HttpError("INVALID_CREDENTIALS", INVALID_CREDENTIALS_MESSAGE).toBody());
      void deps.notify.emit(loginFailedEvent(email.trim().toLowerCase()), requestId); // best-effort, not awaited
      return;
    }
    const publicUser = toPublicUser(user);
    res.status(200).json({
      access_token: signAccessToken(publicUser, deps.jwtSecret, deps.jwtExpiresInSeconds),
      token_type: "Bearer",
      expires_in: deps.jwtExpiresInSeconds,
      user: publicUser,
    });
    void deps.notify.emit(loginSucceededEvent(publicUser), requestId); // best-effort, not awaited
  };
}

export function meHandler(): RequestHandler {
  return (_req, res) => {
    const user = locals(res).user;
    if (!user) throw new HttpError("UNAUTHENTICATED", "Missing bearer token");
    res.status(200).json(toPublicUser(user));
  };
}
