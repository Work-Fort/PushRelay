import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { migrate, PostgresStore } from "../../src/adapters/postgres/index.js";
import { PostgresShardAccess } from "../../src/adapters/postgres/shard-access.js";
import { PermissionExpiredError } from "../../src/core/index.js";
import type {
  Registration,
  SealedToken,
  SecretHash,
  Shard,
  ShardStorePort,
} from "../../src/core/index.js";
import { describePostgres, setUpPostgres } from "./open-postgres.js";

const now = Date.UTC(2030, 0, 1);
const later = now + 24 * 60 * 60 * 1000;
const leaseMillis = 60_000;
const hash = () => randomUUID() as SecretHash;
const shard = "5a" as Shard;

async function enroll(store: ShardStorePort) {
  const proof = { handleHash: hash(), challengeHash: hash() };
  await store.createPending({
    ...proof,
    purpose: "enrollment",
    provider: "fcm",
    sealedToken: "v2.k1.iv.text" as SealedToken,
    expiresAt: later,
  });
  const deviceId = randomUUID();
  const credentialHash = hash();
  await store.completeEnrollment({ ...proof, deviceId, credentialHash, now });
  return { deviceId, credentialHash };
}

const registrationOf = (deviceId: string): Registration => ({
  registrationId: randomUUID(),
  generation: 1,
  deviceId,
  wakeTokenHash: hash(),
  senderKeyThumbprint: "synthetic",
  expiresAt: later,
});

describePostgres("PostgresStore", () => {
  const { pool, connect, openStore } = setUpPostgres();

  const beginWake = async (store: ShardStorePort) => {
    const registration = registrationOf((await enroll(store)).deviceId);
    await store.createRegistration(registration);
    const wake = {
      registrationId: registration.registrationId,
      generation: 1,
      idempotencyKeyHash: hash(),
      attemptId: randomUUID(),
      now,
      leaseExpiresAt: now + leaseMillis,
      keyExpiresAt: later,
    };
    expect((await store.beginWake(wake)).kind).toBe("started");
    return wake;
  };

  const attemptAt = <Wake extends object>(wake: Wake, time: number) => ({
    ...wake,
    attemptId: randomUUID(),
    now: time,
    leaseExpiresAt: time + leaseMillis,
  });

  it("migrates again without effect, also concurrently", async () => {
    const { credentialHash } = await enroll((await openStore()).forShard(shard));
    await Promise.all([migrate(pool()), migrate(connect()), migrate(connect())]);
    const { rows } = await pool().query("SELECT version FROM schema_migrations");
    expect(rows).toEqual([{ version: 1 }]);
    const store = (await openStore()).forShard(shard);
    expect(await store.findDevice(credentialHash)).not.toBeNull();
  });

  it("creates the tables once for concurrent first starts", async () => {
    const schema = `test_${randomUUID().replaceAll("-", "")}`;
    await pool().query(`CREATE SCHEMA ${schema}`);
    try {
      const starts = Array.from({ length: 3 }, () =>
        migrate(connect({ options: `-c search_path=${schema}` })),
      );
      await Promise.all(starts);
    } finally {
      await pool().query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  it("saves nothing if the permission ends while a change waits", async () => {
    const store = await openStore();
    const { deviceId, credentialHash } = await enroll(store.forShard(shard));
    const lock = new PostgresShardAccess(connect(), shard);
    let expiresAt = 0;
    let holder: Promise<void> | undefined;
    await new Promise<void>((locked) => {
      holder = lock.write(async () => {
        expiresAt = Date.now() + 300;
        locked();
        await sleep(500);
      });
    });
    const revocation = store.forShard(shard, { expiresAt }).revokeDevice(deviceId);
    const refused = expect(revocation).rejects.toThrow(PermissionExpiredError);
    await Promise.all([holder, refused]);
    expect(await store.forShard(shard).findDevice(credentialHash)).not.toBeNull();
  });

  it.each([true, false])(
    "ignores a paused sender whose lease was taken over, accepted: %s",
    async (accepted) => {
      const paused = (await openStore()).forShard(shard);
      const other = new PostgresStore(connect()).forShard(shard);
      const wake = await beginWake(paused);

      const early = attemptAt(wake, now + leaseMillis - 1);
      expect(await other.beginWake(early)).toEqual({ kind: "in_flight" });
      const taken = attemptAt(wake, now + leaseMillis);
      expect((await other.beginWake(taken)).kind).toBe("started");

      await paused.finishWake({ ...wake, accepted });
      const retry = attemptAt(wake, now + leaseMillis + 1);
      expect(await paused.beginWake(retry)).toEqual({ kind: "in_flight" });

      await other.finishWake({ ...taken, accepted: true });
      await paused.finishWake({ ...wake, accepted: false });
      expect(await paused.beginWake(retry)).toEqual({ kind: "duplicate" });
    },
  );

  it("lets one of several processes take over a lost attempt", async () => {
    const wake = await beginWake((await openStore()).forShard(shard));
    const stores = [pool(), connect(), connect()].map((each) =>
      new PostgresStore(each).forShard(shard),
    );
    const results = await Promise.all(
      stores.map((store) => store.beginWake(attemptAt(wake, now + leaseMillis))),
    );
    expect(results.map(({ kind }) => kind).sort()).toEqual([
      "in_flight",
      "in_flight",
      "started",
    ]);
  });

  it("frees a shard from a paused transaction, whose commit then fails", async () => {
    const { deviceId, credentialHash } = await enroll(
      (await openStore()).forShard(shard),
    );
    const paused = new PostgresShardAccess(
      connect({ idle_in_transaction_session_timeout: 200 }),
      shard,
    );
    let locked = () => {};
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    const late = paused.write(async (client) => {
      await client.query(
        "UPDATE devices SET provider_generation = 99 WHERE device_id = $1",
        [deviceId],
      );
      locked();
      await sleep(1_000);
    });
    const failure = expect(late).rejects.toThrow();
    await hasLock;
    const store = (await openStore()).forShard(shard);
    expect(await store.markProviderGone(deviceId, 1)).toBe(true);
    await failure;
    expect(await store.findDevice(credentialHash)).toMatchObject({
      providerGeneration: 1,
    });
    // Its pool goes on with a new connection.
    expect(await paused.write(async () => "works")).toBe("works");
  });

  // With another default, a transaction would go on with outdated data after it
  // has waited for the lock.
  it.each(["read committed", "repeatable read"])(
    "leaves nothing of a device that is revoked concurrently, with %s",
    async (isolation) => {
      const racing = connect();
      racing.on("connect", (client) => {
        void client.query(
          `SET default_transaction_isolation = '${isolation}'`,
        );
      });
      const store = new PostgresStore(racing).forShard(shard);
      for (let round = 0; round < 15; round++) {
        const { deviceId } = await enroll(store);
        const pending = {
          handleHash: hash(),
          challengeHash: hash(),
          purpose: "rotation" as const,
          deviceId,
          fromGeneration: 1,
          sealedToken: "v2.k1.iv.text" as SealedToken,
          expiresAt: later,
        };
        await Promise.all([
          store.createRegistration(registrationOf(deviceId)),
          store.createPending(pending),
          store.revokeDevice(deviceId),
          store.createRegistration(registrationOf(deviceId)),
          store.completeRotation({ ...pending, now }),
        ]);
        const { rows } = await racing.query(
          `SELECT device_id FROM devices WHERE device_id = $1
           UNION ALL SELECT device_id FROM registrations WHERE device_id = $1
           UNION ALL SELECT device_id FROM pending_proofs WHERE device_id = $1`,
          [deviceId],
        );
        expect(rows).toEqual([]);
      }
    },
  );

  it("deletes what has expired, in every shard", async () => {
    const store = await openStore();
    const proofs = ["00", "ff"].map((name) => ({
      shard: name as Shard,
      proofHash: hash(),
    }));
    for (const { shard: name, proofHash } of proofs) {
      const each = store.forShard(name);
      await each.claimProof({ proofHash, expiresAt: now + 1, now });
      await each.claimProof({ proofHash: hash(), expiresAt: now + 2, now });
    }
    await store.sweep(now + 1);
    const { rows } = await pool().query(
      "SELECT shard, expires_at FROM used_proofs ORDER BY shard",
    );
    expect(rows).toEqual([
      { shard: "00", expires_at: String(now + 2) },
      { shard: "ff", expires_at: String(now + 2) },
    ]);
  });

  it("keeps the cursor of key rotation", async () => {
    const store = await openStore();
    expect(await store.loadCursor()).toBeNull();
    await store.saveCursor("10" as Shard);
    await store.saveCursor(shard);
    expect(await new PostgresStore(connect()).loadCursor()).toBe(shard);
  });

  it.each(["devices", "pending_proofs"])(
    "finds remaining %s by index",
    async (table) => {
      const client = await pool().connect();
      try {
        await client.query("BEGIN");
        // Enough rows for the planner to bother.
        await client.query(
          table === "devices"
            ? `INSERT INTO devices SELECT '5a', 'd' || i, 'c' || i, 'fcm', 1,
                 'v2.k2.iv.' || i FROM generate_series(1, 5000) AS i`
            : `INSERT INTO pending_proofs SELECT '5a', 'h' || i, 'c' || i,
                 'enrollment', 'fcm', NULL, NULL, 'v2.k2.iv.' || i, 1
               FROM generate_series(1, 5000) AS i`,
        );
        await client.query(`ANALYZE ${table}`);
        const { rows } = await client.query(
          `EXPLAIN SELECT count(*) FROM ${table} WHERE shard = '5a'
           AND (substr(sealed_token, 1, 36) < 'v2.k2.'
             OR substr(sealed_token, 1, 36) >= 'v2.k2/')`,
        );
        const plan = JSON.stringify(rows);
        expect(plan).toContain(`${table}_key`);
        expect(plan).toMatch(/Index Cond: .*substr/);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );
});
