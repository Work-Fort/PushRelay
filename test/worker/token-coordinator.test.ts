import { describe, expect, it } from "vitest";
import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import { shardOfToken, type Shard } from "../../src/core/index.js";
import type { Client } from "../support/test-relay.js";
import { setUpBrokerWorker } from "./open-broker-relay.js";

const object = { name: "token-coordinator" };
const burstSize = 40;
const wakeBurstSize = 24;

describe("the Worker with a token broker", () => {
  const { broker, google, worker, createClient } = setUpBrokerWorker();
  let wakeTokens: readonly string[] = [];

  /** Makes the coordinator lose its memory, if it still has any. */
  const evict = () =>
    worker()
      .evictDurableObject("TOKEN_COORDINATOR", object)
      .catch((error: Error) => {
        if (!error.message.includes("not currently running")) throw error;
      });

  /** Many wakes at once, each of its own registration. */
  async function burst(client: Client) {
    const before = { asked: broker.requests.length, minted: broker.minted.length };
    broker.maxRunning = 0;
    const wakes = await Promise.all(
      wakeTokens.map(async (wakeToken) => {
        const start = performance.now();
        const { status } = await client.wake(wakeToken);
        return { status, millis: performance.now() - start };
      }),
    );
    const slowest = Math.round(Math.max(...wakes.map(({ millis }) => millis)));
    const result = {
      statuses: new Set(wakes.map(({ status }) => status)),
      asked: broker.requests.slice(before.asked).map((r) => r.refreshRejected),
      minted: broker.minted.length - before.minted,
      maxRunning: broker.maxRunning,
    };
    console.log(
      `${wakes.length} wakes: ${result.asked.length} broker requests, ` +
        `${result.minted} tokens made, slowest wake ${slowest} ms`,
    );
    // Within the lease of a wake, also on a busy disk.
    expect(slowest).toBeLessThan(45_000);
    return result;
  }

  it("asks the broker once for a cold burst", async () => {
    broker.delayMillis = 300;
    // The first requests of all, so no isolate and no object has a token yet.
    const client = await createClient();
    const answers = await Promise.all(
      Array.from({ length: burstSize }, () =>
        client.call("/v1/enrollments/complete"),
      ),
    );
    // Refused for their content, so they had a permission.
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([409]));
    expect(broker.requests).toEqual([{ kid: "w1", refreshRejected: false }]);
    expect(broker.minted).toHaveLength(1);
    expect(broker.maxRunning).toBe(1);
  });

  it("forces one new token for a burst of 401 answers", async () => {
    const client = await createClient();
    wakeTokens = await registerMany(client);
    expect(await burst(client)).toEqual({
      statuses: new Set([202]),
      asked: [],
      minted: 0,
      maxRunning: 0,
    });
    broker.revoke("broker-token-1-1");
    // Also if the coordinator has forgotten the token meanwhile.
    await evict();
    expect(await burst(client)).toEqual({
      statuses: new Set([202]),
      asked: [true],
      minted: 1,
      maxRunning: 1,
    });
    expect(google().sent.length).toBeGreaterThanOrEqual(2 * wakeBurstSize);
  }, 120_000);

  it("has no token and no permission in any storage or snapshot", async () => {
    const storage = await worker().getDurableObjectStorage(
      "TOKEN_COORDINATOR",
      object,
    );
    // Only what the test environment itself keeps: the object's name.
    expect(await storage.exec("SELECT name FROM sqlite_master")).toEqual([
      { name: "__miniflare_do_name" },
    ]);
    expect(
      JSON.stringify(await storage.exec("SELECT * FROM __miniflare_do_name")),
    ).not.toContain("broker-token");
    const store = new DurableObjectStore((await worker().getEnv()).RELAY_STORE);
    const used = new Set(wakeTokens.map((token) => shardOfToken(token)));
    const snapshots = await Promise.all(
      [...used].map((shard) => store.exportShardSnapshot(shard as Shard)),
    );
    const text = JSON.stringify(snapshots);
    expect(text).toContain("device_id");
    expect(text).not.toContain("broker-token");
    expect(text).not.toMatch(/permission/i);
  });

  // Last, because the test's own stubs keep the object from being evicted.
  it("shares one request in a coordinator that was evicted", async () => {
    const { TOKEN_COORDINATOR: namespace } = await worker().getEnv();
    const get = () =>
      Promise.all(
        Array.from({ length: burstSize }, async () => {
          const result = await namespace
            .get(namespace.idFromName(object.name))
            .get({});
          return result.kind === "granted" ? result.grant.accessToken : result.reason;
        }),
      );
    await evict();
    broker.maxRunning = 0;
    const asked = broker.requests.length;
    expect(new Set(await get())).toEqual(new Set(["broker-token-1-2"]));
    expect(broker.requests.slice(asked)).toEqual([
      { kid: "w1", refreshRejected: false },
    ]);
    expect(broker.maxRunning).toBe(1);
  });
});

/** Several devices, so that no quota of one of them matters. */
async function registerMany(client: Client): Promise<string[]> {
  const wakeTokens: string[] = [];
  for (let device = 0; device < 4; device++) {
    const { credential } = await client.enroll();
    const registrations = await Promise.all(
      Array.from({ length: wakeBurstSize / 4 }, () => client.register(credential)),
    );
    wakeTokens.push(...registrations.map(({ wakeToken }) => wakeToken));
  }
  return wakeTokens;
}
