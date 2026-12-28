export interface RateLimit {
  /** What is limited, for example "enrollment". */
  readonly bucket: string;
  /** Who is limited. Pass a hash or an ID, never a credential. */
  readonly key: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

export type RateLimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface RateLimiterPort {
  /** Counts one use and says whether it is within the limit. */
  take(limit: RateLimit): Promise<RateLimitDecision>;
}
