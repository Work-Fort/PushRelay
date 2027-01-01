import { fileURLToPath, URL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { DurableObjectKeyRotationStore } from "../../src/adapters/cloudflare/durable-object-key-rotation-store.js";
import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import type { Env } from "../../src/adapters/cloudflare/worker.js";
import type { Shard } from "../../src/core/index.js";
import { RotatingShard } from "../support/key-rotation-contract.js";
import { keyring, openBox } from "../support/keyrings.js";

const PROVIDER_TOKEN_KEYS = keyring("k2", "k1");

const server = createTestHarness({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  workers: [{ configPath: "wrangler.toml", secrets: { PROVIDER_TOKEN_KEYS } }],
});
const worker = server.getWorker<Env>();

beforeAll(async () => {
  await server.listen();
});
afterAll(() => server.close());

const tick = async () => {
  server.clearLogs();
  const { outcome } = await worker.scheduled({
    cron: "*/15 * * * *",
    scheduledTime: new Date(),
  });
  expect(outcome).toBe("ok");
  const logs = JSON.stringify(server.getLogs());
  const [text = "{}"] = /\{\\"type\\":\\"key_rotation\\".*?\}/.exec(logs) ?? [];
  return { logs, event: JSON.parse(text.replaceAll('\\"', '"')) };
};

it(
  "rewraps the real shards in scheduled ticks",
  async () => {
    const { RELAY_STORE, KEY_ROTATION } = await worker.getEnv();
    const relay = new RotatingShard(
      {
        store: new DurableObjectStore(RELAY_STORE),
        rotation: new DurableObjectKeyRotationStore(RELAY_STORE, KEY_ROTATION),
      },
      "ff" as Shard,
    );
    const device = await relay.enroll(
      await (await openBox("k1")).seal("synthetic-token", "fcm"),
    );

    const first = await tick();
    expect(first.event).toMatchObject({
      targetKeyId: "k2",
      retirementSafe: false,
      shardsComplete: 200,
      shardsMissing: 56,
      remainingDevices: 1,
      rowsRewrapped: 0,
    });
    const second = await tick();
    expect(second.event).toMatchObject({
      retirementSafe: true,
      shardsComplete: 256,
      remainingDevices: 0,
      rowsRewrapped: 1,
    });
    const third = await tick();
    expect(third.event).toMatchObject({
      retirementSafe: true,
      rowsRewrapped: 0,
    });
    expect(await relay.tokenOf(device, await openBox("k2"))).toBe(
      "synthetic-token",
    );
    for (const { logs } of [first, second, third]) {
      expect(logs).not.toMatch(/synthetic-token|AQEB|AgIC|v2\./);
    }
  },
  120_000,
);

it("has no route for it", async () => {
  for (const path of ["/v1/rewrap", "/v1/key-rotation", "/admin/rewrap"]) {
    const response = await server.fetch(`http://localhost:8787${path}`, {
      method: "POST",
    });
    expect(response.status).toBe(404);
  }
});
