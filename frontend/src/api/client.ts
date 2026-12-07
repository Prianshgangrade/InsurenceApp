// The ONE place that talks to the network. Everything goes to the API gateway (VITE_API_BASE_URL), never to a
// backend service directly (context/01 section 4 + 8).
import type { ApiErrorBody, FieldIssue } from "./types.ts";

export const TOKEN_KEY = "access_token";

export const API_BASE_URL: string = (
  (import.meta.env.VITE_API_BASE_URL as string | undefined) || "http://localhost:8000/api/v1"
).replace(/\/+$/, "");

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: FieldIssue[];
  constructor(status: number, code: string, message: string, details: FieldIssue[] = []) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isApiError(e: unknown): e is ApiClientError {
  return e instanceof ApiClientError;
}

// ---- token storage (localStorage["access_token"]; wrapped because storage can throw) ---------------------
export function getToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}
export function setToken(token: string): void {
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* storage unavailable: the session just won't survive a reload */
  }
}
export function clearToken(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

// ---- 401 handling ----------------------------------------------------------------------------------------
type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler = () => {
  if (window.location.pathname !== "/login") window.location.assign("/login");
};
/** The app registers a router-aware handler; the default falls back to a hard redirect. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler ?? (() => window.location.assign("/login"));
}

// ---- request ---------------------------------------------------------------------------------------------
export type QueryValue = string | number | boolean | null | undefined;
/** Query params are passed as plain objects of optional primitives (interfaces without an index signature allowed). */
export type QueryParams = { [key: string]: QueryValue } | object;
export interface RequestOptions {
  query?: QueryParams;
  body?: unknown;
  /** false = do not attach the token and do not treat a 401 as "session expired" (login only). */
  auth?: boolean;
  /** A non-JSON request body (an uploaded file's bytes). Sent as is: never JSON-stringified, never JSON content type. */
  raw?: { data: ArrayBuffer | Uint8Array; contentType: string };
  /** "blob" = return the response body as a Blob (a file download) instead of parsing JSON. Errors stay JSON. */
  as?: "json" | "blob";
}

function buildUrl(path: string, query?: QueryParams): string {
  const url = `${API_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query) as [string, QueryValue][]) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== "object" || value === null || !("error" in value)) return false;
  const err = (value as { error: unknown }).error;
  return (
    typeof err === "object" &&
    err !== null &&
    typeof (err as { code?: unknown }).code === "string" &&
    typeof (err as { message?: unknown }).message === "string"
  );
}

export async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const { query, body, auth = true, raw, as = "json" } = options;
  // A file download takes whatever the file is: no Accept header (the browser's default applies).
  const headers: Record<string, string> = as === "blob" ? {} : { Accept: "application/json" };
  if (auth) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  let requestBody: BodyInit | undefined;
  if (raw) {
    headers["Content-Type"] = raw.contentType;
    requestBody = raw.data as BodyInit;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    requestBody = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(buildUrl(path, query), { method, headers, body: requestBody });
  } catch {
    throw new ApiClientError(
      0,
      "NETWORK_ERROR",
      "Cannot reach the server. Check that the API gateway is running and try again.",
    );
  }

  if (as === "blob" && response.ok) return (await response.blob()) as T;

  let payload: unknown = undefined;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }

  if (response.ok) return payload as T;

  if (response.status === 401 && auth && !(isErrorBody(payload) && payload.error.code === "INVALID_CREDENTIALS")) {
    clearToken();
    unauthorizedHandler();
  }
  if (isErrorBody(payload)) {
    throw new ApiClientError(response.status, payload.error.code, payload.error.message, payload.error.details ?? []);
  }
  throw new ApiClientError(response.status, "UNEXPECTED_RESPONSE", `Unexpected response from the server (HTTP ${response.status}).`);
}

export const http = {
  get: <T>(path: string, query?: QueryParams) => request<T>("GET", path, { query }),
  post: <T>(path: string, body?: unknown, options: Omit<RequestOptions, "body"> = {}) =>
    request<T>("POST", path, { ...options, body }),
  put: <T>(path: string, body?: unknown) => request<T>("PUT", path, { body }),
  /** PUT a file's raw bytes (not JSON); `query` carries e.g. ?filename=. */
  putRaw: <T>(path: string, data: ArrayBuffer | Uint8Array, contentType: string, query?: QueryParams) =>
    request<T>("PUT", path, { raw: { data, contentType }, query }),
  /** Authenticated GET of a file; resolves to the Blob. */
  getBlob: (path: string) => request<Blob>("GET", path, { as: "blob" }),
};
