import { fileURLToPath, URL } from "node:url";
import { afterAll, beforeAll } from "vitest";
import { createTestHarness } from "wrangler";
import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import type { Env } from "../../src/adapters/cloudflare/worker.js";
import type { OpenRelay } from "../support/relay-contract.js";
import { createTestRelay } from "../support/relay-under-test.js";

/**
 * Starts test-relay.ts in workerd for the tests of the calling file. Proofs are
 * then verified by workerd's Web Crypto, not by that of Node.js.
 */
export function setUpWorkerdRelay(): OpenRelay {
  return setUpTestWorker().openRelay;
}

export function setUpTestWorker() {
  const server = createTestHarness({
    root: fileURLToPath(new URL(".", import.meta.url)),
    workers: [{ configPath: "test-relay.wrangler.toml" }],
  });
  beforeAll(async () => {
    await server.listen();
  });
  afterAll(() => server.close());

  const openRelay: OpenRelay = async () =>
    createTestRelay(
      "http://localhost:8787",
      new DurableObjectStore(
        (await server.getWorker<Env>().getEnv()).RELAY_STORE,
      ),
      async ({ url, init }, settings) => {
        const headers = new Headers(init.headers);
        headers.set("X-Test-Settings", JSON.stringify(settings));
        const response = await server.fetch(url, {
          method: "POST",
          headers: Object.fromEntries(headers),
          body: (init.body as string | undefined) ?? null,
        });
        return {
          response: response as unknown as Response,
          sent: JSON.parse(response.headers.get("X-Test-Sent") ?? "[]"),
        };
      },
    );
  return { worker: server.getWorker<Env>(), openRelay };
}
