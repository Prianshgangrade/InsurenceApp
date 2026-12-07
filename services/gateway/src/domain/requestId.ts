// X-Request-Id: the gateway generates one if absent, echoes it and forwards it (CLAUDE.md cross-service standards).
import { randomUUID } from "node:crypto";

const ACCEPTABLE = /^[\x21-\x7e]{1,128}$/; // visible ASCII, bounded length (safe to log and forward)

/** Keeps a sane inbound id; otherwise (absent, repeated, empty, oversized, control chars) generates a UUIDv4. */
export function normalizeRequestId(value: string | string[] | undefined, generate: () => string = randomUUID): string {
  if (typeof value === "string" && ACCEPTABLE.test(value)) return value;
  return generate();
}
