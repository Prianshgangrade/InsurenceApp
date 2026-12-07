// Path handling for the gateway pipeline (context/02 sections 0-1; 01 section 3: strip `/api/v1` only).
export const API_PREFIX = "/api/v1";

/** Splits a raw request target (`/a/b?x=1`) into path and query (query keeps its leading `?`, or is ""). */
export function splitTarget(rawUrl: string): { path: string; query: string } {
  const i = rawUrl.indexOf("?");
  return i === -1 ? { path: rawUrl, query: "" } : { path: rawUrl.slice(0, i), query: rawUrl.slice(i) };
}

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/**
 * True for any path containing `/internal` (02 section 1 pipeline step 2). Checked case-insensitively on the raw
 * path and on its percent-decoded form, so `/%69nternal` or `/INTERNAL` cannot slip past.
 */
export function containsInternal(rawPath: string): boolean {
  const needle = "/internal";
  if (rawPath.toLowerCase().includes(needle)) return true;
  const decoded = safeDecode(rawPath);
  return decoded === null ? false : decoded.toLowerCase().includes(needle);
}

/** Service-local path = public path minus `/api/v1`; null when the path is not under the public prefix. */
export function stripApiPrefix(rawPath: string): string | null {
  if (rawPath === API_PREFIX) return "";
  return rawPath.startsWith(`${API_PREFIX}/`) ? rawPath.slice(API_PREFIX.length) : null;
}

/**
 * Decoded segments of a service-local path (`/policies/abc` -> ["policies","abc"]), or null when a segment is not
 * safely routable: undecodable, contains `/` or `\` once decoded, is `.`/`..`, or is empty (`//`, trailing `/`).
 * Matching on decoded segments makes the role guard see the same route the downstream framework will.
 */
export function pathSegments(servicePath: string): string[] | null {
  if (!servicePath.startsWith("/")) return null;
  const out: string[] = [];
  for (const raw of servicePath.slice(1).split("/")) {
    const s = safeDecode(raw);
    if (s === null || s === "" || s === "." || s === ".." || s.includes("/") || s.includes("\\")) return null;
    out.push(s);
  }
  return out;
}
