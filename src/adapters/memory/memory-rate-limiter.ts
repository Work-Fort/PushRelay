import type {
  ClockPort,
  RateLimit,
  RateLimitDecision,
  RateLimiterPort,
} from "../../core/index.js";

/** Counts in fixed windows, within this process. */
export class MemoryRateLimiter implements RateLimiterPort {
  readonly #windows = new Map<string, { endsAt: number; used: number }>();

  constructor(private readonly clock: ClockPort) {}

  async take(limit: RateLimit): Promise<RateLimitDecision> {
    const now = this.clock.now();
    const id = JSON.stringify([limit.bucket, limit.key]);
    let window = this.#windows.get(id);
    if (!window || now >= window.endsAt) {
      window = { endsAt: now + limit.windowSeconds * 1000, used: 0 };
      this.#windows.set(id, window);
    }
    if (window.used >= limit.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil((window.endsAt - now) / 1000),
      };
    }
    window.used += 1;
    return { allowed: true };
  }
}
