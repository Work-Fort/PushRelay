import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import {
  advanceKeyRotation,
  shardOfToken,
  verifyKeyRotation,
  type Shard,
} from "../../src/core/index.js";
import { keyring, openBox } from "../support/keyrings.js";
import { describeSnapshotContract } from "../support/snapshot-contract.js";
import { Client, createProof } from "../support/test-relay.js";
import { setUpTestWorker } from "../worker/open-test-relay.js";
import {
  createPostgresRelay,
  describePostgres,
  setUpPostgres,
} from "./open-postgres.js";

describePostgres("a switchover from Cloudflare to PostgreSQL", () => {
  const { worker, openRelay } = setUpTestWorker();
  const { pool, openStore } = setUpPostgres();

  it("keeps clients working, and revoked ones out", async () => {
    const before = await openRelay();
    const client = new Client(before);
    const active = await client.enroll("active-token");
    const activeGrant = await client.register(active.credential);
    const rotated = await client.enroll("old-token");
    const rotatedGrant = await client.register(rotated.credential);
    const answer = await client.beginRotation(rotated.credential, "new-token");
    await client.manage(
      rotated.credential,
      "/v1/token-rotations/complete",
      answer,
    );
    const revoked = await client.enroll("revoked-token");
    const revokedGrant = await client.register(revoked.credential);
    const { status: revocation } = await client.manage(
      revoked.credential,
      "/v1/device/revoke",
    );
    expect(revocation).toBeLessThan(300);
    const pending = await client.beginEnrollment("pending-token");
    const used = {
      Authorization: `DPoP ${activeGrant.wakeToken}`,
      DPoP: createProof(activeGrant.wakeToken, client.wakeUrl, client.now),
      "Idempotency-Key": randomUUID(),
    };
    expect(
      (await client.wake(activeGrant.wakeToken, { headers: used })).status,
    ).toBe(202);

    const source = new DurableObjectStore((await worker.getEnv()).RELAY_STORE);
    const target = await openStore();
    const files: string[] = [];
    // Only the shards in use, because the others have nothing to lose.
    const shards = new Set(
      [
        active.credential,
        rotated.credential,
        revoked.credential,
        pending.pending_handle,
      ].map((token) => shardOfToken(token) as Shard),
    );
    for (const shard of shards) {
      const file = JSON.stringify(await source.exportShardSnapshot(shard));
      files.push(file);
      expect(await target.importShardSnapshot(shard, JSON.parse(file))).toEqual(
        expect.objectContaining({ kind: "imported", revokedDevices: 0 }),
      );
    }
    const secrets = [
      ...[active, rotated, revoked].map(({ credential }) => credential),
      ...[activeGrant, rotatedGrant, revokedGrant].map((g) => g.wakeToken),
      ...["active", "old", "new", "revoked", "pending"].map((t) => `${t}-token`),
      ...Object.values(pending),
      ...Object.values(answer),
    ];
    for (const secret of secrets) expect(files.join()).not.toContain(secret);

    // The same origin and tokens, with the other store.
    const moved = new Client(createPostgresRelay(pool(), before.origin));
    const wake = async (token: string, more = {}) => {
      const { status, sent } = await moved.wake(token, more);
      return [status, sent[0]?.providerToken];
    };
    expect(await wake(activeGrant.wakeToken)).toEqual([202, "active-token"]);
    expect(await wake(rotatedGrant.wakeToken)).toEqual([202, "new-token"]);
    expect((await wake(revokedGrant.wakeToken))[0]).toBe(401);
    // A proof stays used, and an accepted key a duplicate.
    expect((await wake(activeGrant.wakeToken, { headers: used }))[0]).toBe(401);
    const { "Idempotency-Key": key } = used;
    const [, sentAgain] = await wake(activeGrant.wakeToken, {
      headers: { "Idempotency-Key": key },
    });
    expect(sentAgain).toBeUndefined();
    expect(
      (await moved.call("/v1/enrollments/complete", pending)).status,
    ).toBe(200);

    // The same keyring opens everything, so it can also be replaced.
    const deps = {
      store: target,
      secretBox: await openBox("k2", "k1"),
      clock: { now: () => moved.now },
      events: { report: () => {} },
    };
    // Enough batches for all shards at once.
    const progress = await advanceKeyRotation(deps, { maxBatches: 1_000 });
    expect(progress.retirementSafe).toBe(true);
    expect((await verifyKeyRotation(deps)).retirementSafe).toBe(true);
    moved.keyring = keyring("k2");
    expect(await wake(rotatedGrant.wakeToken)).toEqual([202, "new-token"]);
  });
});

describePostgres("a way back to Cloudflare", () => {
  const { worker } = setUpTestWorker();
  const { openStore } = setUpPostgres();
  describeSnapshotContract("PostgreSQL to Durable Object", async () => ({
    source: await openStore(),
    target: new DurableObjectStore((await worker.getEnv()).RELAY_STORE),
  }));
});
