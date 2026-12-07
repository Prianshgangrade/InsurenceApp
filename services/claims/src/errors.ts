/** Uniform error envelope (CLAUDE.md, 02 §0.2): {"error":{"code","message","details"?}}; details only on VALIDATION_ERROR. */

export interface ErrorDetail {
  field: string;
  issue: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ErrorBody {
  error: { code: string; message: string; details?: ErrorDetail[] };
}

export function errorBody(code: string, message: string, details?: ErrorDetail[]): ErrorBody {
  const error: ErrorBody["error"] = { code, message };
  if (code === "VALIDATION_ERROR") error.details = details && details.length > 0 ? details : [{ field: "body", issue: "invalid" }];
  return { error };
}

export const unauthenticated = (message: string) => new ApiError(401, "UNAUTHENTICATED", message);
export const forbidden = (message = "Your role is not allowed to perform this action") =>
  new ApiError(403, "FORBIDDEN", message);
export const badRequest = (message: string) => new ApiError(400, "BAD_REQUEST", message);
export const notFound = (message = "Claim not found") => new ApiError(404, "NOT_FOUND", message);
export const validationError = (details: ErrorDetail[]) =>
  new ApiError(422, "VALIDATION_ERROR", "Request validation failed", details);
export const upstreamUnavailable = (message: string) => new ApiError(502, "UPSTREAM_UNAVAILABLE", message);
export const upstreamTimeout = (message: string) => new ApiError(504, "UPSTREAM_TIMEOUT", message);
