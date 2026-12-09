// Shared gateway types (context/02 section 0.1 + section 1).
export const ROLES = ["CLIENT", "ADMIN"] as const;
export type Role = (typeof ROLES)[number];

/** Downstream services the gateway proxies to (context/01 section 2). */
export const SERVICE_NAMES = ["policy", "claims", "underwriting", "billing", "notify"] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

/** Everything the gateway can proxy to: the five health-checked services plus the RAG assistant (01 section 2, #7),
 *  profile (#8), security (#9) and agents (#10). Those four are not in SERVICE_NAMES on purpose:
 *  /system/health keeps its six-service contract (02 section 1). */
export type ProxyTarget = ServiceName | "rag" | "profile" | "security" | "agents";
export const RAG_PORT = 8006;
export const PROFILE_PORT = 8007;
export const SECURITY_PORT = 8008;
export const AGENTS_PORT = 8009;

/** Default local ports (context/01 section 2); service URLs default to http://localhost:<port> (01 section 7). */
export const SERVICE_PORTS: Readonly<Record<ServiceName, number>> = {
  policy: 8001,
  claims: 8002,
  underwriting: 8003,
  billing: 8004,
  notify: 8005,
};

/** `User` exactly as exposed by the API (02 section 1) - never carries password data. */
export interface PublicUser {
  id: string;
  email: string;
  full_name: string;
  role: Role;
}

/** Seed record (03 section 1): the public user plus its bcrypt hash. */
export interface UserRecord extends PublicUser {
  password_hash: string;
}

export function toPublicUser(u: PublicUser): PublicUser {
  return { id: u.id, email: u.email, full_name: u.full_name, role: u.role };
}
