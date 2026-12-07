// Gateway -> Notify `POST /internal/events` (call G, context/01 section 4): BEST-EFFORT, 2 s timeout, never throws.
import type { EventIn } from "../domain/events";
import type { Logger } from "../logger";

export interface NotifyClient {
  /** Resolves when the attempt is over (delivered, failed or timed out). Never rejects. */
  emit(event: EventIn, requestId: string): Promise<void>;
}

export interface HttpNotifyClientOptions {
  baseUrl: string;
  internalApiKey: string;
  timeoutMs: number;
  logger: Logger;
}

export function createHttpNotifyClient(opts: HttpNotifyClientOptions): NotifyClient {
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/internal/events`;
  return {
    async emit(event, requestId) {
      try {
        const res = await fetch(url, {
          method: "POST",
          // Internal calls carry X-Internal-Key and X-Request-Id only (01 section 3).
          headers: { "Content-Type": "application/json", "X-Internal-Key": opts.internalApiKey, "X-Request-Id": requestId },
          body: JSON.stringify(event),
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
        await res.arrayBuffer().catch(() => undefined);
        if (res.status !== 201) {
          opts.logger.warn("notify event rejected", { request_id: requestId, event_type: event.event_type, status: res.status });
        }
      } catch (e) {
        const err = e as Error;
        opts.logger.warn("notify event not delivered", {
          request_id: requestId,
          event_type: event.event_type,
          reason: err.name === "TimeoutError" ? "timeout" : err.message,
        });
      }
    },
  };
}

/** Used when no Notify is wanted (tests): drops every event. */
export const noopNotifyClient: NotifyClient = { emit: async () => undefined };
