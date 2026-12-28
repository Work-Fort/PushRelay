import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  exportSnapshots,
  importSnapshots,
} from "../../src/adapters/node/snapshot-files.js";
import {
  hashSecret,
  shardSnapshotVersion,
  SnapshotError,
  type SealedToken,
  type Shard,
  type ShardSnapshot,
  type SnapshotPort,
} from "../../src/core/index.js";
import { openBox } from "../support/keyrings.js";

const empty = (shard: Shard): ShardSnapshot => ({
  schema_version: shardSnapshotVersion,
  shard,
  devices: [],
  revoked_devices: [],
  pending_proofs: [],
  registrations: [],
  wakes: [],
  used_proofs: [],
  key_rotation_state: null,
});

/** Only what these files need. The real stores have their own contract. */
class FakeStore implements SnapshotPort {
  readonly shards = new Map<Shard, ShardSnapshot>();
  imports = 0;

  async exportShardSnapshot(shard: Shard) {
    return this.shards.get(shard) ?? empty(shard);
  }

  async importShardSnapshot(shard: Shard, snapshot: unknown) {
    this.imports += 1;
    if (this.shards.get(shard)?.devices.length) {
      return { kind: "not_empty" } as const;
    }
    const content = snapshot as ShardSnapshot;
    this.shards.set(shard, content);
    const devices = content.devices.length;
    return { kind: "imported", devices, revokedDevices: 0 } as const;
  }
}

const shard = "a0" as Shard;
let directory: string;
let source: FakeStore;

const withDevice = async (): Promise<ShardSnapshot> => ({
  ...empty(shard),
  devices: [
    {
      device_id: `dev_${randomUUID()}`,
      credential_hash: await hashSecret(randomUUID()),
      provider: "fcm",
      provider_generation: 1,
      sealed_token: (await (await openBox("k1")).seal("t", "fcm")) as SealedToken,
      gone: false,
    },
  ],
});

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "push-relay-files-"));
  source = new FakeStore();
  source.shards.set(shard, await withDevice());
});
afterEach(() => rm(directory, { recursive: true, force: true }));

it("moves all shards, and can be called again", async () => {
  expect(await exportSnapshots(source, directory)).toEqual({
    shards: 256,
    devices: 1,
  });
  const target = new FakeStore();
  expect(await importSnapshots(target, directory)).toEqual({
    imported: 256,
    unchanged: 0,
    conflicts: [],
    devices: 1,
    revokedDevices: 0,
  });
  expect(target.shards.get(shard)).toEqual(source.shards.get(shard));
  expect(await importSnapshots(target, directory)).toMatchObject({
    unchanged: 1,
    conflicts: [],
  });
});

it("names shards with other content, and leaves them", async () => {
  await exportSnapshots(source, directory);
  const target = new FakeStore();
  const other = await withDevice();
  target.shards.set(shard, other);
  const { conflicts } = await importSnapshots(target, directory);
  expect(conflicts).toEqual([shard]);
  expect(target.shards.get(shard)).toBe(other);
});

it("never mixes two exports", async () => {
  await exportSnapshots(source, directory);
  await expect(exportSnapshots(source, directory)).rejects.toThrow(SnapshotError);
});

it("writes nothing if any file is missing or damaged", async () => {
  await exportSnapshots(source, directory);
  const target = new FakeStore();
  const file = join(directory, "ff.json");
  const text = await readFile(file, "utf8");
  for (const bad of [text.slice(1), text.replace('"ff"', '"fe"'), null]) {
    if (bad === null) await rm(file);
    else await writeFile(file, bad);
    await expect(importSnapshots(target, directory)).rejects.toThrow(/^ff\.json/);
  }
  expect(target.imports).toBe(0);
});

it("notices a store that didn't keep what it got", async () => {
  await exportSnapshots(source, directory);
  const target = new FakeStore();
  target.exportShardSnapshot = async (each) => empty(each);
  await expect(importSnapshots(target, directory)).rejects.toThrow(
    "shard a0 differs after its import",
  );
});
