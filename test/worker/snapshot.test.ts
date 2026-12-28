import { expect, it } from "vitest";
import {
  DurableObjectStore,
  shardObjectName,
} from "../../src/adapters/cloudflare/durable-object-store.js";
import type { Shard } from "../../src/core/index.js";
import { describeSnapshotContract } from "../support/snapshot-contract.js";
import { setUpTestWorker } from "./open-test-relay.js";

const from = setUpTestWorker();
const to = setUpTestWorker();
const storeOf = async ({ worker }: typeof from) =>
  new DurableObjectStore((await worker.getEnv()).RELAY_STORE);

describeSnapshotContract("Durable Object", async () => ({
  source: await storeOf(from),
  target: await storeOf(to),
}));

it("refuses to act for a shard that the object doesn't hold", async () => {
  const { RELAY_STORE } = await from.worker.getEnv();
  const object = RELAY_STORE.get(
    RELAY_STORE.idFromName(shardObjectName("f0" as Shard)),
  );
  await expect(
    (async () => object.exportShardSnapshot("f1" as Shard))(),
  ).rejects.toThrow("another shard");
});
