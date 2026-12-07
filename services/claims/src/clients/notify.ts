/** Call (G): Claims -> Notify POST /internal/events (02 §6), BEST-EFFORT (01 §5): 2 s timeout, errors are
 * swallowed and logged, never change the primary response. */

import type { EventIn } from "../domain/types.js";
import type { Logger } from "../logger.js";
import { callPeer } from "./http.js";
import type { CallContext, PeerOptions } from "./http.js";

export interface NotifyClient {
  /** Never throws. */
  emit(event: EventIn, ctx: CallContext): Promise<void>;
}

export class HttpNotifyClient implements NotifyClient {
  constructor(
    private readonly opts: PeerOptions,
    private readonly log: Logger,
  ) {}

  async emit(event: EventIn, ctx: CallContext): Promise<void> {
    try {
      const res = await callPeer("notify", this.opts, "POST", "/internal/events", ctx, event);
      if (res.status !== 201 && res.status !== 200) {
        this.log.warn("event not accepted by notify", {
          request_id: ctx.requestId,
          event_type: event.event_type,
          entity_id: event.entity_id,
          status: res.status,
        });
      }
    } catch (err) {
      this.log.warn("event delivery to notify failed (best-effort, swallowed)", {
        request_id: ctx.requestId,
        event_type: event.event_type,
        entity_id: event.entity_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
