import { beforeAll, describe, expect, it } from "vitest";
import { PermissionExpiredError } from "../../src/core/index.js";
import type {
  BeginWake,
  PendingEnrollment,
  PendingRotation,
  Registration,
  SealedToken,
  SecretHash,
  Shard,
  ShardStorePort,
  StorePort,
} from "../../src/core/index.js";

const now = Date.UTC(2030, 0, 1);
const later = now + 60_000;

let counter = 0;
const unique = (name: string) => `${name}-${++counter}`;
const hash = (name = "hash") => unique(name) as SecretHash;
const sealed = (name = "sealed") => unique(name) as SealedToken;

/**
 * What every StorePort has to do. The store may be shared by all tests: each
 * uses its own identifiers. All but the last ones use a single shard.
 */
export function describeStoreContract(
  name: string,
  open: () => Promise<StorePort>,
): void {
  describe(`${name} store contract`, () => {
    let allShards: StorePort;
    let store: ShardStorePort;
    beforeAll(async () => {
      allShards = await open();
      store = allShards.forShard("00" as Shard);
    });

    const beginEnrollment = async (): Promise<PendingEnrollment> => {
      const pending: PendingEnrollment = {
        purpose: "enrollment",
        provider: "fcm",
        handleHash: hash("handle"),
        challengeHash: hash("challenge"),
        sealedToken: sealed(),
        expiresAt: later,
      };
      expect(await store.createPending(pending)).toBe(true);
      return pending;
    };

    const enroll = async () => {
      const { handleHash, challengeHash, sealedToken } = await beginEnrollment();
      const deviceId = unique("device");
      const credentialHash = hash("credential");
      const result = await store.completeEnrollment({
        handleHash,
        challengeHash,
        deviceId,
        credentialHash,
        now,
      });
      expect(result.kind).toBe("completed");
      return { deviceId, credentialHash, sealedToken };
    };

    const beginRotation = async (
      deviceId: string,
      fromGeneration = 1,
    ): Promise<PendingRotation> => {
      const pending: PendingRotation = {
        purpose: "rotation",
        deviceId,
        fromGeneration,
        handleHash: hash("handle"),
        challengeHash: hash("challenge"),
        sealedToken: sealed(),
        expiresAt: later,
      };
      expect(await store.createPending(pending)).toBe(true);
      return pending;
    };

    const completeRotation = (
      { handleHash, challengeHash }: PendingRotation,
      deviceId: string,
    ) => store.completeRotation({ handleHash, challengeHash, deviceId, now });

    const register = async (deviceId: string): Promise<Registration> => {
      const registration: Registration = {
        registrationId: unique("registration"),
        generation: 1,
        deviceId,
        wakeTokenHash: hash("wake-token"),
        senderKeyThumbprint: unique("thumbprint"),
        expiresAt: later,
      };
      expect(await store.createRegistration(registration)).toBe(true);
      return registration;
    };

    const wakeOf = (
      { registrationId, generation }: Registration,
      change: Partial<BeginWake> = {},
    ): BeginWake => ({
      registrationId,
      generation,
      idempotencyKeyHash: hash("key"),
      attemptId: unique("attempt"),
      now,
      leaseExpiresAt: now + 1_000,
      keyExpiresAt: now + 10_000,
      ...change,
    });

    describe("enrollment", () => {
      it("creates a device at generation 1", async () => {
        const { deviceId, credentialHash } = await enroll();
        expect(await store.findDevice(credentialHash)).toEqual({
          deviceId,
          provider: "fcm",
          providerGeneration: 1,
        });
      });

      it("completes once, also for concurrent calls", async () => {
        const { handleHash, challengeHash } = await beginEnrollment();
        const results = await Promise.all(
          Array.from({ length: 5 }, () =>
            store.completeEnrollment({
              handleHash,
              challengeHash,
              deviceId: unique("device"),
              credentialHash: hash("credential"),
              now,
            }),
          ),
        );
        expect(results.map(({ kind }) => kind).sort()).toEqual([
          "completed",
          ...Array<string>(4).fill("refused"),
        ]);
      });

      it("keeps the handle after a wrong challenge", async () => {
        const { handleHash, challengeHash } = await beginEnrollment();
        const input = {
          handleHash,
          deviceId: unique("device"),
          credentialHash: hash("credential"),
          now,
        };
        const wrong = await store.completeEnrollment({
          ...input,
          challengeHash: hash("wrong"),
        });
        expect(wrong).toEqual({ kind: "refused" });
        expect(await store.findDevice(input.credentialHash)).toBeNull();
        const right = await store.completeEnrollment({ ...input, challengeHash });
        expect(right.kind).toBe("completed");
      });

      it("refuses an expired handle", async () => {
        const { handleHash, challengeHash } = await beginEnrollment();
        const result = await store.completeEnrollment({
          handleHash,
          challengeHash,
          deviceId: unique("device"),
          credentialHash: hash("credential"),
          now: later,
        });
        expect(result).toEqual({ kind: "refused" });
      });

      it("refuses the handle of a rotation, and the other way round", async () => {
        const { deviceId } = await enroll();
        const rotation = await beginRotation(deviceId);
        const asEnrollment = await store.completeEnrollment({
          handleHash: rotation.handleHash,
          challengeHash: rotation.challengeHash,
          deviceId: unique("device"),
          credentialHash: hash("credential"),
          now,
        });
        expect(asEnrollment).toEqual({ kind: "refused" });

        const { handleHash, challengeHash } = await beginEnrollment();
        const asRotation = await store.completeRotation({
          handleHash,
          challengeHash,
          deviceId,
          now,
        });
        expect(asRotation).toEqual({ kind: "refused" });
      });
    });

    describe("token rotation", () => {
      it("puts the new token in use and keeps registrations", async () => {
        const { deviceId } = await enroll();
        const registration = await register(deviceId);
        const rotation = await beginRotation(deviceId);
        expect(await completeRotation(rotation, deviceId)).toEqual({
          kind: "completed",
          device: { deviceId, provider: "fcm", providerGeneration: 2 },
        });
        expect(await store.beginWake(wakeOf(registration))).toEqual({
          kind: "started",
          destination: {
            deviceId,
            provider: "fcm",
            providerGeneration: 2,
            sealedToken: rotation.sealedToken,
          },
        });
      });

      it("lets only one of two rotations of a generation win", async () => {
        const { deviceId } = await enroll();
        const rotations = [
          await beginRotation(deviceId),
          await beginRotation(deviceId),
        ];
        const results = await Promise.all(
          rotations.map((rotation) => completeRotation(rotation, deviceId)),
        );
        expect(results.map(({ kind }) => kind).sort()).toEqual([
          "completed",
          "refused",
        ]);
      });

      it("refuses another device's rotation", async () => {
        const { deviceId } = await enroll();
        const other = await enroll();
        const rotation = await beginRotation(deviceId);
        expect(await completeRotation(rotation, other.deviceId)).toEqual({
          kind: "refused",
        });
        expect((await completeRotation(rotation, deviceId)).kind).toBe(
          "completed",
        );
      });
    });

    describe("a permission to act", () => {
      const forShard = (expiresAt: number) =>
        allShards.forShard("00" as Shard, { expiresAt });

      it("is needed until the moment of every change", async () => {
        const { deviceId, credentialHash } = await enroll();
        const registration = await register(deviceId);
        const enrollment = await beginEnrollment();
        const rotation = await beginRotation(deviceId);
        const completion = {
          handleHash: enrollment.handleHash,
          challengeHash: enrollment.challengeHash,
          deviceId: unique("device"),
          credentialHash: hash("credential"),
          now,
        };
        const wake = wakeOf(registration);
        const proof = { proofHash: hash("proof"), expiresAt: later, now };

        const late = forShard(Date.now());
        const lateHandle = hash("handle");
        for (const change of [
          () => late.createPending({ ...enrollment, handleHash: lateHandle }),
          () => late.completeEnrollment(completion),
          () =>
            late.completeRotation({
              handleHash: rotation.handleHash,
              challengeHash: rotation.challengeHash,
              deviceId,
              now,
            }),
          () =>
            late.createRegistration({
              ...registration,
              registrationId: unique("registration"),
              wakeTokenHash: hash("wake-token"),
            }),
          () => late.revokeRegistration(deviceId, registration.registrationId),
          () => late.revokeDevice(deviceId),
          () => late.claimProof(proof),
          () => late.beginWake(wake),
          () => late.finishWake({ ...wake, accepted: true }),
          () => late.markProviderGone(deviceId, 1),
        ]) {
          await expect(change()).rejects.toThrow(PermissionExpiredError);
        }

        // Nothing of that happened, and with a permission all of it does.
        const permitted = forShard(Date.now() + 60_000);
        expect(await permitted.findDevice(credentialHash)).toMatchObject({
          deviceId,
          providerGeneration: 1,
        });
        expect(
          await permitted.completeEnrollment({
            ...completion,
            handleHash: lateHandle,
          }),
        ).toEqual({ kind: "refused" });
        expect(await permitted.claimProof(proof)).toBe(true);
        expect((await permitted.beginWake(wake)).kind).toBe("started");
        await permitted.finishWake({ ...wake, accepted: true });
        expect((await permitted.beginWake(wake)).kind).toBe("duplicate");
        expect((await permitted.completeEnrollment(completion)).kind).toBe(
          "completed",
        );
        expect((await completeRotation(rotation, deviceId)).kind).toBe(
          "completed",
        );
        await permitted.revokeDevice(deviceId);
        expect(await permitted.findDevice(credentialHash)).toBeNull();
      });
    });

    describe("revocation", () => {
      it("ends a device with everything it has", async () => {
        const { deviceId, credentialHash } = await enroll();
        const registration = await register(deviceId);
        const rotation = await beginRotation(deviceId);
        await store.revokeDevice(deviceId);
        await store.revokeDevice(deviceId);

        expect(await store.findDevice(credentialHash)).toBeNull();
        expect(await store.findGrant(registration.wakeTokenHash, now)).toBeNull();
        expect(await store.beginWake(wakeOf(registration))).toEqual({
          kind: "revoked",
        });
        expect(await completeRotation(rotation, deviceId)).toEqual({
          kind: "revoked",
        });
        const lateRotation = {
          ...rotation,
          handleHash: hash("handle"),
        };
        expect(await store.createPending(lateRotation)).toBe(false);
        const late = { ...registration, registrationId: unique("registration") };
        expect(await store.createRegistration(late)).toBe(false);
      });

      it("ends one registration and leaves the others", async () => {
        const { deviceId } = await enroll();
        const first = await register(deviceId);
        const second = await register(deviceId);
        await store.revokeRegistration(deviceId, first.registrationId);
        await store.revokeRegistration(deviceId, first.registrationId);
        expect(await store.findGrant(first.wakeTokenHash, now)).toBeNull();
        expect(await store.findGrant(second.wakeTokenHash, now)).not.toBeNull();
      });

      it("doesn't end another device's registration", async () => {
        const { deviceId } = await enroll();
        const other = await enroll();
        const registration = await register(deviceId);
        await store.revokeRegistration(
          other.deviceId,
          registration.registrationId,
        );
        expect(
          await store.findGrant(registration.wakeTokenHash, now),
        ).not.toBeNull();
      });
    });

    describe("grants", () => {
      it("are found by wake token until they expire", async () => {
        const { deviceId } = await enroll();
        const registration = await register(deviceId);
        const { registrationId, generation, senderKeyThumbprint, expiresAt } =
          registration;
        expect(await store.findGrant(registration.wakeTokenHash, now)).toEqual({
          registrationId,
          generation,
          senderKeyThumbprint,
          expiresAt,
        });
        expect(
          await store.findGrant(registration.wakeTokenHash, later),
        ).toBeNull();
        expect(await store.findGrant(hash("unknown"), now)).toBeNull();
      });
    });

    describe("proof replay", () => {
      it("accepts a proof once, also for concurrent calls", async () => {
        const claim = { proofHash: hash("proof"), expiresAt: later, now };
        const results = await Promise.all(
          Array.from({ length: 5 }, () => store.claimProof(claim)),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await store.claimProof({ ...claim, now: later - 1 })).toBe(false);
      });
    });

    describe("wakes", () => {
      it("start once per idempotency key", async () => {
        const registration = await register((await enroll()).deviceId);
        const wake = wakeOf(registration);
        const attempts = await Promise.all([
          store.beginWake(wake),
          store.beginWake({ ...wake, attemptId: unique("attempt") }),
        ]);
        expect(attempts.map(({ kind }) => kind).sort()).toEqual([
          "in_flight",
          "started",
        ]);
      });

      it("are duplicates once accepted, until the key expires", async () => {
        const registration = await register((await enroll()).deviceId);
        const wake = wakeOf(registration);
        await store.beginWake(wake);
        await store.finishWake({ ...wake, accepted: true });
        const at = (time: number) =>
          store.beginWake({
            ...wake,
            attemptId: unique("attempt"),
            now: time,
          });
        expect(await at(wake.leaseExpiresAt)).toEqual({ kind: "duplicate" });
        expect((await at(wake.keyExpiresAt)).kind).toBe("started");
      });

      it("can be retried after a failure", async () => {
        const registration = await register((await enroll()).deviceId);
        const wake = wakeOf(registration);
        await store.beginWake(wake);
        await store.finishWake({ ...wake, accepted: false });
        expect((await store.beginWake(wake)).kind).toBe("started");
      });

      it("can't be settled by an attempt that lost its lease", async () => {
        const registration = await register((await enroll()).deviceId);
        const lost = wakeOf(registration);
        await store.beginWake(lost);
        const current = {
          ...lost,
          attemptId: unique("attempt"),
          now: lost.leaseExpiresAt,
          leaseExpiresAt: lost.leaseExpiresAt + 1_000,
        };
        expect((await store.beginWake(current)).kind).toBe("started");
        await store.finishWake({ ...lost, accepted: false });
        expect(await store.beginWake(current)).toEqual({ kind: "in_flight" });
      });

      it("scope the idempotency key to the registration", async () => {
        const { deviceId } = await enroll();
        const wake = wakeOf(await register(deviceId));
        await store.beginWake(wake);
        const { registrationId } = await register(deviceId);
        expect((await store.beginWake({ ...wake, registrationId })).kind).toBe(
          "started",
        );
      });

      it("are refused for an expired or another generation", async () => {
        const registration = await register((await enroll()).deviceId);
        expect(
          await store.beginWake(wakeOf(registration, { now: later })),
        ).toEqual({ kind: "revoked" });
        expect(
          await store.beginWake(wakeOf(registration, { generation: 2 })),
        ).toEqual({ kind: "revoked" });
      });
    });

    describe("a dead provider token", () => {
      it("stops wakes until the token is rotated", async () => {
        const { deviceId } = await enroll();
        const registration = await register(deviceId);
        expect(await store.markProviderGone(deviceId, 1)).toBe(true);
        expect(await store.beginWake(wakeOf(registration))).toEqual({
          kind: "gone",
        });
        await completeRotation(await beginRotation(deviceId), deviceId);
        expect((await store.beginWake(wakeOf(registration))).kind).toBe(
          "started",
        );
      });

      it("is ignored when it isn't the current one", async () => {
        const { deviceId } = await enroll();
        const registration = await register(deviceId);
        await completeRotation(await beginRotation(deviceId), deviceId);
        expect(await store.markProviderGone(deviceId, 1)).toBe(false);
        expect((await store.beginWake(wakeOf(registration))).kind).toBe(
          "started",
        );
      });
    });

    describe("shards", () => {
      it("know nothing of each other", async () => {
        const other = allShards.forShard("ff" as Shard);
        const { deviceId, credentialHash } = await enroll();
        const registration = await register(deviceId);
        const rotation = await beginRotation(deviceId);
        const wake = wakeOf(registration);
        const enrollment = {
          ...(await beginEnrollment()),
          deviceId: unique("device"),
          credentialHash: hash("credential"),
          now,
        };

        expect(await other.findDevice(credentialHash)).toBeNull();
        expect(await other.findGrant(registration.wakeTokenHash, now)).toBeNull();
        expect(await other.beginWake(wake)).toEqual({ kind: "revoked" });
        expect(await other.completeEnrollment(enrollment)).toEqual({
          kind: "refused",
        });
        expect(
          await other.completeRotation({ ...rotation, deviceId, now }),
        ).toEqual({ kind: "revoked" });
        expect(await other.createRegistration(registration)).toBe(false);
        expect(await other.markProviderGone(deviceId, 1)).toBe(false);
        await other.revokeRegistration(deviceId, registration.registrationId);
        await other.revokeDevice(deviceId);

        expect(await store.findDevice(credentialHash)).not.toBeNull();
        expect((await store.beginWake(wake)).kind).toBe("started");
        expect((await completeRotation(rotation, deviceId)).kind).toBe(
          "completed",
        );
        expect((await store.completeEnrollment(enrollment)).kind).toBe(
          "completed",
        );
      });

      it("have their own used proofs", async () => {
        const claim = { proofHash: hash("proof"), expiresAt: later, now };
        expect(await store.claimProof(claim)).toBe(true);
        const other = allShards.forShard("01" as Shard);
        expect(await other.claimProof(claim)).toBe(true);
        expect(await other.claimProof(claim)).toBe(false);
        expect(await store.claimProof(claim)).toBe(false);
      });
    });
  });
}
