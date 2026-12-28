import type {
  RateLimit,
  RateLimitDecision,
  RateLimiterPort,
} from "../../core/index.js";
import type { RateLimiterObject } from "./rate-limiter-object.js";

/** RateLimiterPort with one RateLimiterObject for each bucket and key. */
export class DurableObjectRateLimiter implements RateLimiterPort {
  constructor(
    private readonly namespace: DurableObjectNamespace<RateLimiterObject>,
  ) {}

  async take(limit: RateLimit): Promise<RateLimitDecision> {
    const id = this.namespace.idFromName(`${limit.bucket}:${limit.key}`);
    return this.namespace.get(id).take(limit.limit, limit.windowSeconds);
  }
}
