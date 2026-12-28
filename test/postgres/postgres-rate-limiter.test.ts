import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { PostgresRateLimiter } from "../../src/adapters/postgres/index.js";
import { describePostgres, setUpPostgres } from "./open-postgres.js";

describePostgres("PostgresRateLimiter", () => {
  const { pool, connect } = setUpPostgres();
  const limitOf = (limit: number, windowSeconds = 60) => ({
    bucket: "enrollment",
    key: randomUUID(),
    limit,
    windowSeconds,
  });

  it("allows the limit per window and key", async () => {
    const limiter = new PostgresRateLimiter(pool());
    const limit = limitOf(2);
    expect(await limiter.take(limit)).toEqual({ allowed: true });
    expect(await limiter.take(limit)).toEqual({ allowed: true });
    const refused = await limiter.take(limit);
    if (refused.allowed) throw new Error("allowed");
    expect(refused.retryAfterSeconds).toBeGreaterThan(50);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(await limiter.take({ ...limit, key: randomUUID() })).toEqual({
      allowed: true,
    });
    expect(await limiter.take({ ...limit, bucket: "wake" })).toEqual({
      allowed: true,
    });
    // Refused uses don't count, so a higher limit has all of its room.
    expect(await limiter.take({ ...limit, limit: 3 })).toEqual({
      allowed: true,
    });
    expect(await limiter.take(limitOf(0))).toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    });
  });

  it("counts exactly for concurrent processes", async () => {
    const limiters = [pool(), connect()].map(
      (each) => new PostgresRateLimiter(each),
    );
    const limit = limitOf(7);
    const decisions = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        limiters[index % 2]?.take(limit),
      ),
    );
    expect(decisions.filter((decision) => decision?.allowed)).toHaveLength(7);
  });

  it("starts a new window after the last, and deletes only ended ones", async () => {
    const limiter = new PostgresRateLimiter(pool());
    const short = limitOf(1, 1);
    const long = limitOf(1);
    await limiter.take(short);
    await limiter.take(long);
    expect((await limiter.take(short)).allowed).toBe(false);
    await sleep(1_100);
    expect((await limiter.take(short)).allowed).toBe(true);
    expect((await limiter.take(short)).allowed).toBe(false);
    await sleep(1_100);
    await limiter.sweep();
    const { rows } = await pool().query(
      "SELECT key FROM rate_limits WHERE key = ANY($1)",
      [[short.key, long.key]],
    );
    expect(rows).toEqual([{ key: long.key }]);
    expect((await limiter.take(long)).allowed).toBe(false);
  });
});
