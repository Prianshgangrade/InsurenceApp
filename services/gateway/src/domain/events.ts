// Login audit events (context/02 section 7: AUTH_LOGIN_SUCCEEDED / AUTH_LOGIN_FAILED; EventIn in section 6).
import type { PublicUser } from "./types";

export interface EventIn {
  event_type: string;
  actor_user_id: string | null;
  actor_role: "CLIENT" | "ADMIN" | "SYSTEM" | "ANONYMOUS";
  entity_type: "USER";
  entity_id: string | null;
  summary: string;
  data: Record<string, unknown>;
  recipient_user_id: null;
  notification: null;
}

/** entity USER (user id); actor = the user; no notification. Never carries the password or the token. */
export function loginSucceededEvent(user: PublicUser): EventIn {
  return {
    event_type: "AUTH_LOGIN_SUCCEEDED",
    actor_user_id: user.id,
    actor_role: user.role,
    entity_type: "USER",
    entity_id: user.id,
    summary: `User ${user.email} logged in`,
    data: { email: user.email },
    recipient_user_id: null,
    notification: null,
  };
}

/** entity USER (null); `data.email` only; actor ANONYMOUS (02 section 7). The attempted password is never included. */
export function loginFailedEvent(email: string): EventIn {
  return {
    event_type: "AUTH_LOGIN_FAILED",
    actor_user_id: null,
    actor_role: "ANONYMOUS",
    entity_type: "USER",
    entity_id: null,
    summary: "Login failed: invalid credentials",
    data: { email },
    recipient_user_id: null,
    notification: null,
  };
}
