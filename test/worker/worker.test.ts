import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import type { Env } from "../../src/adapters/cloudflare/worker.js";
import type { SealedToken, SecretHash } from "../../src/core/index.js";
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
    expect(response.status).toBe(501);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ code: "not_implemented" });
  });

  it("refuses API requests for another origin", async () => {
    const response = await server.fetch(
      "http://other.example.com/v1/wake",
      { method: "POST" },
    );
    expect(response.status).toBe(421);
  });
});

describeStoreContract("Durable Object", openStore);

describe("the Durable Object", () => {
  it("sweeps what has expired and nothing else", async () => {
    const store = await openStore();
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
    await namespace.get(namespace.idFromName("relay")).sweep(1_000);
    expect(await completeOld()).toEqual({ kind: "refused" });
    expect((await completeNew()).kind).toBe("completed");
  });
});
