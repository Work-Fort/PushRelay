import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  allShards,
  hashSecret,
  type Registration,
  type SealedToken,
  type SecretBoxPort,
  type Shard,
  type ShardSnapshot,
  type SnapshotPort,
  type StorePort,
} from "../../src/core/index.js";
import { openBox } from "./keyrings.js";

const now = Date.UTC(2030, 0, 1);
const later = now + 60_000;
const hash = () => hashSecret(randomUUID());

export type SnapshotStore = StorePort & SnapshotPort;

/** The same shard of a store and of another one, to which it is moved. */
interface Stores {
  readonly source: SnapshotStore;
  readonly target: SnapshotStore;
}

/** What every SnapshotPort has to do. Each test uses another shard. */
export function describeSnapshotContract(
  name: string,
  open: () => Promise<Stores>,
): void {
  describe(`${name}: snapshots`, () => {
    let box: SecretBoxPort;
    let stores: Stores;
    let shard: Shard;
    let used = 0;

    beforeAll(async () => {
      box = await openBox("k1");
      stores = await open();
    });
    beforeEach(() => {
      shard = allShards[used++] as Shard;
    });

    const source = () => stores.source.forShard(shard);
    const target = () => stores.target.forShard(shard);
    const seal = (token = "token") => box.seal(token, "fcm");

    const begin = async (sealedToken?: SealedToken) => {
      const proof = { handleHash: await hash(), challengeHash: await hash() };
      await source().createPending({
        ...proof,
        purpose: "enrollment",
        provider: "fcm",
        sealedToken: sealedToken ?? (await seal()),
        expiresAt: later,
      });
      return {
        ...proof,
        deviceId: `dev_${randomUUID()}`,
        credentialHash: await hash(),
        now,
      };
    };

    const enroll = async (sealedToken?: SealedToken) => {
      const enrollment = await begin(sealedToken);
      expect((await source().completeEnrollment(enrollment)).kind).toBe(
        "completed",
      );
      const { deviceId, credentialHash } = enrollment;
      const registration: Registration = {
        registrationId: `reg_${randomUUID()}`,
        generation: 1,
        deviceId,
        wakeTokenHash: await hash(),
        senderKeyThumbprint: await hash(),
        expiresAt: later,
      };
      expect(await source().createRegistration(registration)).toBe(true);
      return { deviceId, credentialHash, registration };
    };

    const beginRotation = async (deviceId: string, fromGeneration = 1) => {
      const proof = { handleHash: await hash(), challengeHash: await hash() };
      await source().createPending({
        ...proof,
        purpose: "rotation",
        deviceId,
        fromGeneration,
        sealedToken: await seal("rotated"),
        expiresAt: later,
      });
      return { ...proof, deviceId, now };
    };

    const wakeOf = async ({ registrationId, generation }: Registration) => ({
      registrationId,
      generation,
      idempotencyKeyHash: await hash(),
      attemptId: randomUUID(),
      now,
      leaseExpiresAt: now + 1_000,
      keyExpiresAt: now + 10_000,
    });

    /** The snapshot as it arrives elsewhere, after being sent as text. */
    const exportAsText = async () =>
      JSON.parse(
        JSON.stringify(await stores.source.exportShardSnapshot(shard)),
      ) as ShardSnapshot;

    const move = async () => {
      const snapshot = await exportAsText();
      const result = await stores.target.importShardSnapshot(shard, snapshot);
      return { snapshot, result };
    };

    it("moves everything that a shard has", async () => {
      const active = await enroll();
      const rotated = await enroll();
      await source().completeRotation(await beginRotation(rotated.deviceId));
      const gone = await enroll();
      await source().markProviderGone(gone.deviceId, 1);
      const revoked = await enroll();
      await source().revokeDevice(revoked.deviceId);

      const enrollment = await begin();
      const rotation = await beginRotation(rotated.deviceId, 2);
      const proof = { proofHash: await hash(), expiresAt: later, now };
      await source().claimProof(proof);
      const accepted = await wakeOf(active.registration);
      await source().beginWake(accepted);
      await source().finishWake({ ...accepted, accepted: true });
      const sending = await wakeOf(active.registration);
      await source().beginWake(sending);
      // Enough of one registration for a random order to show.
      for (let count = 0; count < 6; count++) {
        await source().beginWake(await wakeOf(active.registration));
      }

      const { snapshot, result } = await move();
      expect(result).toEqual({
        kind: "imported",
        devices: 3,
        revokedDevices: 0,
      });
      expect(await stores.target.exportShardSnapshot(shard)).toEqual(snapshot);
      expect(snapshot).toMatchObject({
        schema_version: 1,
        shard,
        revoked_devices: [revoked.deviceId],
        key_rotation_state: null,
      });

      expect(await target().findDevice(active.credentialHash)).toEqual({
        deviceId: active.deviceId,
        provider: "fcm",
        providerGeneration: 1,
      });
      const { registration } = rotated;
      expect(
        await target().findGrant(registration.wakeTokenHash, now),
      ).toMatchObject({ registrationId: registration.registrationId });
      const wake = await target().beginWake(await wakeOf(registration));
      if (wake.kind !== "started") throw new Error(wake.kind);
      expect(wake.destination.providerGeneration).toBe(2);
      expect(await box.open(wake.destination.sealedToken, "fcm")).toBe(
        "rotated",
      );
      expect(
        await target().beginWake(await wakeOf(gone.registration)),
      ).toEqual({ kind: "gone" });

      expect(await target().findDevice(revoked.credentialHash)).toBeNull();
      expect(
        await target().findGrant(revoked.registration.wakeTokenHash, now),
      ).toBeNull();

      expect(await target().claimProof(proof)).toBe(false);
      const again = { attemptId: randomUUID() };
      expect(await target().beginWake({ ...accepted, ...again })).toEqual({
        kind: "duplicate",
      });
      expect(await target().beginWake({ ...sending, ...again })).toEqual({
        kind: "in_flight",
      });
      // Its sender may still settle it, as before.
      await target().finishWake({ ...sending, accepted: true });
      expect(await target().beginWake({ ...sending, ...again })).toEqual({
        kind: "duplicate",
      });
      expect((await target().completeEnrollment(enrollment)).kind).toBe(
        "completed",
      );
      expect(await target().completeRotation(rotation)).toMatchObject({
        kind: "completed",
        device: { providerGeneration: 3 },
      });
    });

    it("moves an empty shard", async () => {
      const { snapshot, result } = await move();
      expect(result).toEqual({
        kind: "imported",
        devices: 0,
        revokedDevices: 0,
      });
      expect(snapshot.devices).toEqual([]);
    });

    it("never brings back what was revoked after the export", async () => {
      const { deviceId, credentialHash, registration } = await enroll();
      await beginRotation(deviceId);
      await source().beginWake(await wakeOf(registration));
      const { snapshot } = await move();

      for (const store of [stores.source, stores.target]) {
        await store.forShard(shard).revokeDevice(deviceId);
        // The shard is empty now, so only the memory of the revocation is left.
        expect(await store.importShardSnapshot(shard, snapshot)).toEqual({
          kind: "imported",
          devices: 0,
          revokedDevices: 1,
        });
        expect(await store.exportShardSnapshot(shard)).toEqual({
          ...snapshot,
          devices: [],
          revoked_devices: [deviceId],
          pending_proofs: [],
          registrations: [],
          wakes: [],
        });
        expect(
          await store.forShard(shard).findDevice(credentialHash),
        ).toBeNull();
      }
    });

    it("remembers revocations of the store that it comes from", async () => {
      const { deviceId } = await enroll();
      const old = await exportAsText();
      await source().revokeDevice(deviceId);
      expect((await move()).result).toMatchObject({ devices: 0 });
      expect(await stores.target.importShardSnapshot(shard, old)).toEqual({
        kind: "imported",
        devices: 0,
        revokedDevices: 1,
      });
    });

    it("refuses a shard that has content, and changes nothing", async () => {
      const { deviceId, registration } = await enroll();
      const { snapshot } = await move();
      await target().revokeRegistration(deviceId, registration.registrationId);
      const before = await stores.target.exportShardSnapshot(shard);
      expect(await stores.target.importShardSnapshot(shard, snapshot)).toEqual({
        kind: "not_empty",
      });
      expect(await stores.target.exportShardSnapshot(shard)).toEqual(before);
      expect(
        await target().findGrant(registration.wakeTokenHash, now),
      ).toBeNull();
    });

    it("lets only one of concurrent imports in", async () => {
      await enroll();
      const snapshot = await exportAsText();
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          stores.target.importShardSnapshot(shard, snapshot),
        ),
      );
      expect(results.map(({ kind }) => kind).sort()).toEqual([
        "imported",
        ...Array<string>(3).fill("not_empty"),
      ]);
    });

    it("refuses what isn't a snapshot of this shard, without effect", async () => {
      await enroll();
      const snapshot = await exportAsText();
      const [device] = snapshot.devices;
      const { schema_version: _, ...unversioned } = snapshot;
      const unsealed = { ...device, sealed_token: "raw-token" };
      for (const [invalid, message] of [
        [null, "schema_version"],
        [unversioned, "schema_version"],
        [{ ...snapshot, schema_version: 2 }, "schema_version"],
        [{ ...snapshot, shard: "ff" }, "another shard"],
        [{ ...snapshot, devices: [device, device] }, "duplicate in devices"],
        [{ ...snapshot, devices: [unsealed] }, "devices[0].sealed_token"],
      ] as const) {
        await expect(
          stores.target.importShardSnapshot(shard, invalid),
        ).rejects.toThrow(message);
      }
      expect(await stores.target.exportShardSnapshot(shard)).toMatchObject({
        devices: [],
        registrations: [],
      });
    });

    it("never exports a token that isn't sealed", async () => {
      await enroll("synthetic-raw-token" as SealedToken);
      const error: unknown = await stores.source
        .exportShardSnapshot(shard)
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("invalid devices[0].sealed_token");
      expect(String(error)).not.toContain("synthetic-raw-token");
    });
  });
}
