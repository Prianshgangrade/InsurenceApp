// Uniform error envelope (CLAUDE.md "Errors"; context/02 section 0.2).
export type ErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHENTICATED"
  | "INVALID_CREDENTIALS"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION_ERROR"
  | "INTERNAL_ERROR"
  | "UPSTREAM_UNAVAILABLE"
  | "UPSTREAM_TIMEOUT";

export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION_ERROR: 422,
  INTERNAL_ERROR: 500,
  UPSTREAM_UNAVAILABLE: 502,
  UPSTREAM_TIMEOUT: 504,
};

export interface FieldIssue {
  field: string;
  issue: string;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: FieldIssue[] };
}

/** Builds the envelope; `details` is emitted only for VALIDATION_ERROR (and then always non-empty). */
export function errorBody(code: ErrorCode, message: string, details?: FieldIssue[]): ApiErrorBody {
  if (code === "VALIDATION_ERROR") {
    const d = details && details.length > 0 ? details : [{ field: "body", issue: message }];
    return { error: { code, message, details: d } };
  }
  return { error: { code, message } };
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details?: FieldIssue[];
  constructor(code: ErrorCode, message: string, details?: FieldIssue[]) {
    super(message);
    this.name = "HttpError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.details = details;
  }
  toBody(): ApiErrorBody {
    return errorBody(this.code, this.message, this.details);
  }
}

/** True when `value` is a well-formed ApiError envelope (decides whether a downstream 502/504 is relayed as is). */
export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const e = (value as Record<string, unknown>).error;
  if (typeof e !== "object" || e === null || Array.isArray(e)) return false;
  const { code, message } = e as Record<string, unknown>;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) && typeof message === "string" && message.length > 0;
}
