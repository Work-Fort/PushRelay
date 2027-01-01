import { fileURLToPath, URL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import {
  DurableObjectStore,
  shardObjectName,
} from "../../src/adapters/cloudflare/durable-object-store.js";
import { DurableObjectRateLimiter } from "../../src/adapters/cloudflare/durable-object-rate-limiter.js";
import type { Env } from "../../src/adapters/cloudflare/worker.js";
import type { SealedToken, SecretHash, Shard } from "../../src/core/index.js";
import { describeStoreContract } from "../support/store-contract.js";

// RELAY_ORIGIN of wrangler.toml. The harness makes every request http.
const origin = "http://localhost:8787";

const server = createTestHarness({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  workers: [{ configPath: "wrangler.toml" }],
});
const worker = server.getWorker<Env>();
const openStore = async () =>
  new DurableObjectStore((await worker.getEnv()).RELAY_STORE);

beforeAll(async () => {
  await server.listen();
});
afterAll(() => server.close());

describe("the Worker", () => {
  it("answers GET /healthz", async () => {
    const response = await server.fetch(`${origin}/healthz`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("forwards API requests to the core", async () => {
    const response = await server.fetch(`${origin}/v1/wake`, {
      method: "POST",
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ code: "invalid_token" });
  });

  it("refuses API requests for another origin", async () => {
    const response = await server.fetch(
      "http://other.example.com/v1/wake",
      { method: "POST" },
    );
    expect(response.status).toBe(421);
  });

  it("fails a scheduled sweep without a keyring", async () => {
    const { outcome } = await worker.scheduled({
      cron: "*/15 * * * *",
      scheduledTime: new Date(),
    });
    expect(outcome).toBe("exception");
  });
});

describeStoreContract("Durable Object", openStore);

describe("the Durable Object", () => {
  it("sweeps what has expired and nothing else", async () => {
    const shard = "a0" as Shard;
    const store = (await openStore()).forShard(shard);
    const { RELAY_STORE: namespace } = await worker.getEnv();
    const begin = async (name: string, expiresAt: number) => {
      const handleHash = `${name}-handle` as SecretHash;
      const challengeHash = `${name}-challenge` as SecretHash;
      await store.createPending({
        purpose: "enrollment",
        provider: "apns",
        handleHash,
        challengeHash,
        sealedToken: "sealed" as SealedToken,
        expiresAt,
      });
      // At time 0 neither has expired, so only the sweep can make a difference.
      return () =>
        store.completeEnrollment({
          handleHash,
          challengeHash,
          deviceId: `${name}-device`,
          credentialHash: `${name}-credential` as SecretHash,
          now: 0,
        });
    };
    const completeOld = await begin("old", 1_000);
    const completeNew = await begin("new", 1_001);
    await namespace.get(namespace.idFromName(shardObjectName(shard))).sweep(1_000);
    expect(await completeOld()).toEqual({ kind: "refused" });
    expect((await completeNew()).kind).toBe("completed");
  });
});

describe("the rate limiter", () => {
  const open = async () =>
    new DurableObjectRateLimiter((await worker.getEnv()).RATE_LIMITER);

  it("allows the limit per bucket and key, also for concurrent uses", async () => {
    const limiter = await open();
    const quota = { bucket: "a", key: "k", limit: 3, windowSeconds: 600 };
    const uses = await Promise.all(
      Array.from({ length: 6 }, () => limiter.take(quota)),
    );
    expect(uses.filter(({ allowed }) => allowed)).toHaveLength(3);
    const limited = await limiter.take(quota);
    if (limited.allowed) throw new Error("not limited");
    expect(limited.retryAfterSeconds).toBeGreaterThan(590);
    expect(limited.retryAfterSeconds).toBeLessThanOrEqual(600);
    for (const other of [{ key: "l" }, { bucket: "b" }]) {
      expect((await limiter.take({ ...quota, ...other })).allowed).toBe(true);
    }
  });

  it("starts again after the window", async () => {
    const limiter = await open();
    const quota = { bucket: "short", key: "k", limit: 1, windowSeconds: 1 };
    expect((await limiter.take(quota)).allowed).toBe(true);
    expect((await limiter.take(quota)).allowed).toBe(false);
    await expect
      .poll(async () => (await limiter.take(quota)).allowed, { timeout: 5_000 })
      .toBe(true);
  });
});
