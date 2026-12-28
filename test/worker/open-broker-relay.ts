import { fileURLToPath } from "node:url";
import { afterAll, beforeAll } from "vitest";
import { createTestHarness } from "wrangler";
import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import type { Env } from "../../src/adapters/cloudflare/worker.js";
import { FakeTokenBroker } from "../support/fake-token-broker.js";
import { keyring } from "../support/keyrings.js";
import { startFakeGoogle } from "../support/node-process.js";
import { Client, type TestRelay } from "../support/test-relay.js";

const origin = "http://localhost:8787";

/**
 * Starts the real Worker in workerd for the tests of the calling file, with a
 * token broker. Its clock is the real one.
 */
export function setUpBrokerWorker(change: Record<string, string> = {}) {
  const broker = new FakeTokenBroker();
  let outside: Awaited<ReturnType<typeof startFakeGoogle>>;
  let server: ReturnType<typeof createTestHarness>;
  beforeAll(async () => {
    outside = await startFakeGoogle(broker);
    const { FAKE_GOOGLE_URL, ...settings } = outside.env;
    server = createTestHarness({
      root: fileURLToPath(new URL(".", import.meta.url)),
      workers: [
        {
          configPath: "broker-relay.wrangler.toml",
          vars: {
            ...settings,
            RELAY_ORIGIN: origin,
            PROVIDER_TOKEN_KEYS: keyring("k1"),
            OUTSIDE_URL: FAKE_GOOGLE_URL,
            ...change,
          },
        },
      ],
    });
    await server.listen();
  });
  afterAll(async () => {
    await server.close();
    outside.close();
  });

  const worker = () => server.getWorker<Env>();
  const call: TestRelay["call"] = async ({ path, headers = {}, body }) => {
    const before = outside.google.sent.length;
    const response = await server.fetch(origin + path, {
      method: "POST",
      headers: { ...headers },
      body: JSON.stringify(body ?? {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers as unknown as Headers,
      body: text ? JSON.parse(text) : undefined,
      sent: outside.google.sent.slice(before),
    };
  };
  /** A client with proofs of the current time. */
  const createClient = async () => {
    const client = new Client({
      origin,
      store: new DurableObjectStore((await worker().getEnv()).RELAY_STORE),
      call,
      authorize: () => Promise.reject(new Error("not used")),
    });
    Object.defineProperty(client, "now", { get: () => Date.now() });
    return client;
  };
  return { broker, google: () => outside.google, worker, createClient };
}
