import { expect, it } from "vitest";
import { ManualClock, MemoryRateLimiter } from "../../src/adapters/memory/index.js";

const limit = { bucket: "enrollment", key: "a", limit: 2, windowSeconds: 60 };

it("allows the limit per window and key", async () => {
  const clock = new ManualClock();
  const limiter = new MemoryRateLimiter(clock);
  expect(await limiter.take(limit)).toEqual({ allowed: true });
  expect(await limiter.take(limit)).toEqual({ allowed: true });
  clock.advance(15_000);
  expect(await limiter.take(limit)).toEqual({
    allowed: false,
    retryAfterSeconds: 45,
  });
  expect(await limiter.take({ ...limit, key: "b" })).toEqual({ allowed: true });
  expect(await limiter.take({ ...limit, bucket: "wake" })).toEqual({
    allowed: true,
  });
  clock.advance(45_000);
  expect(await limiter.take(limit)).toEqual({ allowed: true });
});
