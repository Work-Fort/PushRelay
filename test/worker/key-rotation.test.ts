import { describe, expect, it } from "vitest";
import { DurableObjectKeyRotationStore } from "../../src/adapters/cloudflare/durable-object-key-rotation-store.js";
import {
  DurableObjectStore,
  shardObjectName,
} from "../../src/adapters/cloudflare/durable-object-store.js";
import { shardOfToken, type Shard } from "../../src/core/index.js";
import {
  describeKeyRotationContract,
  RotatingShard,
} from "../support/key-rotation-contract.js";
import { keyring, openBox } from "../support/keyrings.js";
import { Client } from "../support/test-relay.js";
import { setUpTestWorker } from "./open-test-relay.js";

/** Starts a relay with 256 empty shards for the tests of the calling `describe`. */
function setUpShards() {
  const { worker, openRelay } = setUpTestWorker();
  return {
    openRelay,
    open: async () => {
      const { RELAY_STORE, KEY_ROTATION } = await worker.getEnv();
      return {
        store: new DurableObjectStore(RELAY_STORE),
        rotation: new DurableObjectKeyRotationStore(RELAY_STORE, KEY_ROTATION),
      };
    },
    storageOf: (shard: Shard) =>
      worker.getDurableObjectStorage("RELAY_STORE", {
        name: shardObjectName(shard),
      }),
  };
}

const tables = [
  "devices",
  "pending_proofs",
  "registrations",
  "wakes",
  "used_proofs",
  "key_rotation_state",
];

type Storage = Awaited<
  ReturnType<ReturnType<typeof setUpShards>["storageOf"]>
>;
type Row = Record<string, string | number | null>;

async function takeSnapshot(storage: Storage): Promise<string> {
  const rows: Record<string, unknown> = {};
  for (const table of tables) {
    rows[table] = await storage.exec(`SELECT * FROM ${table}`);
  }
  return JSON.stringify(rows);
}

async function restore(storage: Storage, snapshot: string): Promise<void> {
  const content = JSON.parse(snapshot) as Record<string, Row[]>;
  for (const table of tables) {
    await storage.exec(`DELETE FROM ${table}`);
    for (const row of content[table] ?? []) {
      const columns = Object.keys(row);
      await storage.exec(
        `INSERT INTO ${table} (${columns.join()})
         VALUES (${columns.map(() => "?").join()})`,
        ...Object.values(row),
      );
    }
  }
}

// The relay enrolls in a random shard. So each test that enrolls through it has
// a relay of its own, where that shard can't be one that another test has used.
describe("a restored snapshot", () => {
  const { openRelay, open, storageOf } = setUpShards();

  it("wakes devices and completes again after a snapshot is restored", async () => {
    const client = new Client(await openRelay());
    const { credential } = await client.enroll("synthetic-token");
    const { wakeToken } = await client.register(credential);
    const shard = shardOfToken(credential) as Shard;
    const relay = new RotatingShard(await open(), shard);
    relay.now = client.now;
    const storage = await storageOf(shard);
    const expectWake = async (token: string) => {
      const { status, sent } = await client.wake(wakeToken);
      expect([status, sent[0]?.providerToken]).toEqual([202, token]);
    };

    // Everything with k1, then a token rotation with k2 pending beside it.
    const withK1 = await takeSnapshot(storage);
    client.keyring = keyring("k2", "k1");
    const answer = await client.beginRotation(credential, "rotated-token");
    const mixed = await takeSnapshot(storage);
    expect(mixed).toContain('"v2.k1.');
    expect(mixed).toContain('"v2.k2.');

    const box = await openBox("k2", "k1");
    expect((await relay.advance(box)).retirementSafe).toBe(true);
    await expectWake("synthetic-token");

    for (const snapshot of [withK1, mixed]) {
      await restore(storage, snapshot);
      await expectWake("synthetic-token");
      expect(await relay.verify(box)).toMatchObject({
        retirementSafe: false,
        remainingDevices: 1,
      });
      expect((await relay.advance(box)).retirementSafe).toBe(true);
    }

    // The old key is gone, also for the pending rotation.
    client.keyring = keyring("k2");
    await expectWake("synthetic-token");
    const completed = await client.manage(
      credential,
      "/v1/token-rotations/complete",
      answer,
    );
    expect(completed.status).toBe(200);
    await expectWake("rotated-token");
  });
});

describe("an unknown key", () => {
  const { openRelay, storageOf } = setUpShards();

  it("fails a wake whose key is unknown, and changes nothing", async () => {
    const client = new Client(await openRelay());
    client.keyring = keyring("k3");
    const { credential } = await client.enroll("synthetic-token");
    const { wakeToken } = await client.register(credential);
    const storage = await storageOf(shardOfToken(credential) as Shard);
    const devices = await storage.exec("SELECT * FROM devices");
    client.keyring = keyring("k2", "k1");
    const { status, sent } = await client.wake(wakeToken);
    expect([status, sent]).toEqual([500, []]);
    expect(await storage.exec("SELECT * FROM devices")).toEqual(devices);
    client.keyring = keyring("k2", "k3");
    expect((await client.wake(wakeToken)).status).toBe(202);
  });
});

// These name their shards, and each uses another one.
describe("named shards", () => {
  const { open, storageOf } = setUpShards();

  describeKeyRotationContract("Durable Object", open);

  it("keeps its checkpoint and cursor in SQLite", async () => {
    const shard = "f0" as Shard;
    const { rotation } = await open();
    const relay = new RotatingShard(await open(), shard);
    await relay.enroll(await (await openBox("k3")).seal("token", "fcm"));
    await relay.advance(await openBox("k2", "k1"));
    const storage = await storageOf(shard);
    expect(await storage.exec("SELECT * FROM key_rotation_state")).toEqual([
      {
        id: 1,
        target_kid: "k2",
        status: "blocked",
        devices_remaining: 1,
        pending_remaining: 0,
        failed_rows: 1,
        unknown_kids: '["k3"]',
        updated_at: relay.now,
        completed_at: null,
        position_table: null,
        position_key: null,
      },
    ]);
    expect(await rotation.loadCursor()).toBeNull();
    await rotation.saveCursor(shard);
    expect(await rotation.loadCursor()).toBe(shard);
  });

  it("finds remaining devices by index", async () => {
    const plan = await (await storageOf("f1" as Shard)).exec(
      `EXPLAIN QUERY PLAN SELECT count(*) FROM devices
       WHERE substr(sealed_token, 1, 36) < ? OR substr(sealed_token, 1, 36) >= ?`,
      "v2.k2.",
      "v2.k2/",
    );
    expect(JSON.stringify(plan)).toContain("SEARCH devices USING INDEX devices_key");
  });
});
