import { DurableObject } from "cloudflare:workers";
import type { RateLimitDecision } from "../../core/index.js";

interface Window {
  readonly endsAt: number;
  readonly used: number;
}

/** Counts one key of one bucket in fixed windows, and deletes itself after. */
export class RateLimiterObject extends DurableObject {
  async take(limit: number, windowSeconds: number): Promise<RateLimitDecision> {
    const { kv } = this.ctx.storage;
    const now = Date.now();
    const current = kv.get<Window>("window");
    const isNew = !current || now >= current.endsAt;
    const { endsAt, used } = isNew
      ? { endsAt: now + windowSeconds * 1000, used: 0 }
      : current;
    if (used >= limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil((endsAt - now) / 1000),
      };
    }
    // Before any await, so that no other call can come in between.
    kv.put<Window>("window", { endsAt, used: used + 1 });
    if (isNew) await this.ctx.storage.setAlarm(endsAt);
    return { allowed: true };
  }

  override async alarm(): Promise<void> {
    const window = this.ctx.storage.kv.get<Window>("window");
    if (window && Date.now() < window.endsAt) {
      await this.ctx.storage.setAlarm(window.endsAt);
      return;
    }
    await this.ctx.storage.deleteAll();
  }
}
