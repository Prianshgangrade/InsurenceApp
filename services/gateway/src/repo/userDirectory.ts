// In-memory user directory loaded once from SEED_USERS_FILE (context/03 section 1). Read-only: no writes, ever.
import fs from "node:fs";
import { z } from "zod";
import { ROLES, toPublicUser, type PublicUser, type UserRecord } from "../domain/types";

const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

const userRecordSchema = z
  .object({
    id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "must be a lowercase UUIDv4"),
    email: z.string().email(),
    full_name: z.string().min(1),
    role: z.enum(ROLES),
    password_hash: z.string().regex(BCRYPT_HASH, "must be a bcrypt hash"),
  })
  .strict();

const seedFileSchema = z.array(userRecordSchema).min(1);

export interface UserDirectory {
  findByEmail(email: string): UserRecord | undefined;
  findById(id: string): UserRecord | undefined;
  list(): PublicUser[];
  readonly size: number;
}

export class UserDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserDirectoryError";
  }
}

/** Validates the records (shape, bcrypt hashes, unique ids/emails) and returns a frozen lookup. */
export function createUserDirectory(records: unknown): UserDirectory {
  const parsed = seedFileSchema.safeParse(records);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new UserDirectoryError(`invalid seed users: ${issues.join("; ")}`);
  }
  const byEmail = new Map<string, UserRecord>();
  const byId = new Map<string, UserRecord>();
  for (const r of parsed.data) {
    const rec: UserRecord = Object.freeze({ ...r, email: r.email.toLowerCase() });
    if (byEmail.has(rec.email)) throw new UserDirectoryError(`invalid seed users: duplicate email ${rec.email}`);
    if (byId.has(rec.id)) throw new UserDirectoryError(`invalid seed users: duplicate id ${rec.id}`);
    byEmail.set(rec.email, rec);
    byId.set(rec.id, rec);
  }
  return Object.freeze({
    findByEmail: (email: string) => byEmail.get(email.trim().toLowerCase()),
    findById: (id: string) => byId.get(id),
    list: () => [...byId.values()].map(toPublicUser),
    size: byId.size,
  });
}

/** Reads and validates SEED_USERS_FILE (JSON array of {id, email, full_name, role, password_hash}). */
export function loadUserDirectory(file: string): UserDirectory {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new UserDirectoryError(`cannot read SEED_USERS_FILE ${file}: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new UserDirectoryError(`SEED_USERS_FILE ${file} is not valid JSON: ${(e as Error).message}`);
  }
  return createUserDirectory(json);
}
