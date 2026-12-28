import type { Pool } from "pg";
import type {
  RateLimit,
  RateLimitDecision,
  RateLimiterPort,
} from "../../core/index.js";

const nowMillis = "(extract(epoch FROM clock_timestamp()) * 1000)::bigint";

/** Counts in fixed windows, by the database's clock: one for all processes. */
export class PostgresRateLimiter implements RateLimiterPort {
  constructor(private readonly pool: Pool) {}

  async take(limit: RateLimit): Promise<RateLimitDecision> {
    const windowMillis = limit.windowSeconds * 1000;
    if (limit.limit <= 0) {
      return { allowed: false, retryAfterSeconds: limit.windowSeconds };
    }
    // One statement, which locks the row. A use beyond the limit changes nothing.
    const taken = await this.pool.query(
      `INSERT INTO rate_limits AS stored (bucket, key, used, ends_at)
       VALUES ($1, $2, 1, ${nowMillis} + $3::bigint)
       ON CONFLICT (bucket, key) DO UPDATE SET
         used = CASE WHEN stored.ends_at <= excluded.ends_at - $3::bigint
           THEN 1 ELSE stored.used + 1 END,
         ends_at = CASE WHEN stored.ends_at <= excluded.ends_at - $3::bigint
           THEN excluded.ends_at ELSE stored.ends_at END
       WHERE stored.ends_at <= excluded.ends_at - $3::bigint
         OR stored.used < $4::bigint`,
      [limit.bucket, limit.key, windowMillis, limit.limit],
    );
    if (taken.rowCount) return { allowed: true };
    const { rows } = await this.pool.query<{ seconds: number }>(
      `SELECT ceil((ends_at - ${nowMillis}) / 1000.0)::float8 AS seconds
       FROM rate_limits WHERE bucket = $1 AND key = $2`,
      [limit.bucket, limit.key],
    );
    // The window may have ended since.
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, rows[0]?.seconds ?? 1),
    };
  }

  /** Deletes ended windows. Only for space, so call it now and then. */
  async sweep(): Promise<void> {
    // Skips rows in use, so that it neither waits nor deadlocks.
    await this.pool.query(
      `DELETE FROM rate_limits WHERE (bucket, key) IN (
         SELECT bucket, key FROM rate_limits WHERE ends_at <= ${nowMillis}
         FOR UPDATE SKIP LOCKED)`,
    );
  }
}
