import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/index.js";
import {
  advanceKeyRotation,
  allShards,
  verifyKeyRotation,
  type KeyRotationStorePort,
  type Provider,
  type RelayEvent,
  type SealedToken,
  type SecretBoxPort,
  type SecretHash,
  type Shard,
  type ShardStorePort,
  type StorePort,
  type SweepLimits,
} from "../../src/core/index.js";
import { openBox } from "./keyrings.js";

const start = Date.UTC(2030, 0, 1);
const hash = () => randomUUID() as SecretHash;

export interface RotatingStore {
  readonly store: StorePort;
  readonly rotation: KeyRotationStorePort;
}

/** One shard of a store, whose other 255 are in memory: fast, and all its own. */
export class RotatingShard {
  now = start;
  readonly events: RelayEvent[] = [];
  readonly shard: ShardStorePort;
  readonly rotation: KeyRotationStorePort;

  constructor(
    { store, rotation }: RotatingStore,
    readonly name: Shard,
  ) {
    this.shard = store.forShard(name);
    const others = new MemoryStore();
    this.rotation = {
      rotationOf: (shard) =>
        (shard === name ? rotation : others).rotationOf(shard),
      loadCursor: () => others.loadCursor(),
      saveCursor: (shard) => others.saveCursor(shard),
    };
  }

  #deps(secretBox: SecretBoxPort) {
    return {
      store: this.rotation,
      secretBox,
      clock: { now: () => this.now },
      events: { report: (event: RelayEvent) => this.events.push(event) },
    };
  }

  advance(secretBox: SecretBoxPort, limits?: Partial<SweepLimits>) {
    return advanceKeyRotation(this.#deps(secretBox), {
      maxBatches: 1_000,
      ...limits,
    });
  }

  verify(secretBox: SecretBoxPort) {
    return verifyKeyRotation(this.#deps(secretBox));
  }

  async beginEnrollment(
    sealedToken: SealedToken,
    provider: Provider = "fcm",
    expiresAt = start + 60_000,
  ) {
    const proof = { handleHash: hash(), challengeHash: hash() };
    await this.shard.createPending({
      ...proof,
      purpose: "enrollment",
      provider,
      sealedToken,
      expiresAt,
    });
    const deviceId = randomUUID();
    return {
      deviceId,
      complete: async () => {
        const result = await this.shard.completeEnrollment({
          ...proof,
          deviceId,
          credentialHash: hash(),
          now: start,
        });
        expect(result.kind).toBe("completed");
      },
    };
  }

  async enroll(sealedToken: SealedToken, provider?: Provider) {
    const { deviceId, complete } = await this.beginEnrollment(
      sealedToken,
      provider,
    );
    await complete();
    return deviceId;
  }

  async beginRotation(deviceId: string, sealedToken: SealedToken) {
    const proof = { handleHash: hash(), challengeHash: hash() };
    await this.shard.createPending({
      ...proof,
      purpose: "rotation",
      deviceId,
      fromGeneration: 1,
      sealedToken,
      expiresAt: start + 60_000,
    });
    return async () => {
      const input = { ...proof, deviceId, now: start };
      const result = await this.shard.completeRotation(input);
      expect(result.kind).toBe("completed");
    };
  }

  /** What a wake would use. */
  async destination(deviceId: string) {
    const registration = {
      registrationId: randomUUID(),
      generation: 1,
      deviceId,
      expiresAt: start + 60_000,
    };
    await this.shard.createRegistration({
      ...registration,
      wakeTokenHash: hash(),
      senderKeyThumbprint: "synthetic",
    });
    const wake = await this.shard.beginWake({
      ...registration,
      idempotencyKeyHash: hash(),
      attemptId: randomUUID(),
      now: start,
      leaseExpiresAt: start + 1,
      keyExpiresAt: start + 1,
    });
    if (wake.kind !== "started") throw new Error(wake.kind);
    return wake.destination;
  }

  async tokenOf(deviceId: string, secretBox: SecretBoxPort) {
    const { sealedToken, provider } = await this.destination(deviceId);
    return secretBox.open(sealedToken, provider);
  }
}

/** Runs `action` once, after a token was opened and before it is sealed again. */
function duringRewrap(
  box: SecretBoxPort,
  action: () => Promise<unknown>,
): SecretBoxPort {
  let pending: typeof action | undefined = action;
  return {
    activeKeyId: box.activeKeyId,
    open: (sealed, context) => box.open(sealed, context),
    seal: async (token, context) => {
      const now = pending;
      pending = undefined;
      await now?.();
      return box.seal(token, context);
    },
  };
}

/** What every KeyRotationStorePort has to do, with the sweep that uses it. */
export function describeKeyRotationContract(
  name: string,
  open: () => Promise<RotatingStore>,
): void {
  describe(`${name}: key rotation`, () => {
    let boxes: Record<"k1" | "k1and2" | "k2" | "k2and1" | "k3", SecretBoxPort>;
    let relay: RotatingShard;
    let used = 0;

    beforeAll(async () => {
      boxes = {
        k1: await openBox("k1"),
        k1and2: await openBox("k1", "k2"),
        k2: await openBox("k2"),
        k2and1: await openBox("k2", "k1"),
        k3: await openBox("k3"),
      };
    });
    beforeEach(async () => {
      relay = new RotatingShard(await open(), allShards[used++] as Shard);
    });

    it("rewraps pending enrollments, pending rotations and devices", async () => {
      const { k1, k2, k2and1 } = boxes;
      const android = await relay.enroll(await k1.seal("android", "fcm"));
      const ios = await relay.enroll(await k1.seal("ios", "apns"), "apns");
      const enrollment = await relay.beginEnrollment(
        await k1.seal("enrolling", "apns"),
        "apns",
      );
      const completeRotation = await relay.beginRotation(
        ios,
        await k1.seal("ios-rotated", "apns"),
      );
      expect(await relay.verify(k2and1)).toMatchObject({
        retirementSafe: false,
        shardsTotal: 256,
        shardsMissing: 256,
        remainingDevices: 2,
        remainingPending: 2,
      });

      expect(await relay.advance(k2and1)).toEqual({
        targetKeyId: "k2",
        retirementSafe: true,
        shardsTotal: 256,
        shardsComplete: 256,
        shardsMissing: 0,
        shardsInProgress: 0,
        shardsBlocked: 0,
        remainingDevices: 0,
        remainingPending: 0,
        failedRows: 0,
        unknownKeyIds: [],
      });
      expect(relay.events).toMatchObject([
        { type: "key_rotation", retirementSafe: true, rowsRewrapped: 4 },
      ]);

      // From here on without the old key.
      expect(await relay.tokenOf(android, k2)).toBe("android");
      expect(await relay.tokenOf(ios, k2)).toBe("ios");
      await completeRotation();
      await enrollment.complete();
      expect(await relay.tokenOf(ios, k2)).toBe("ios-rotated");
      expect(await relay.tokenOf(enrollment.deviceId, k2)).toBe("enrolling");
      expect((await relay.verify(k2)).retirementSafe).toBe(true);
    });

    it("goes forward in stages, and back again", async () => {
      const { k1, k1and2, k2, k2and1 } = boxes;
      const first = await relay.enroll(await k1.seal("first", "fcm"));
      expect((await relay.advance(k1and2)).retirementSafe).toBe(true);

      const second = await relay.enroll(await k2and1.seal("second", "fcm"));
      // The checkpoints are for k1, so for k2 they say nothing.
      expect(await relay.verify(k2and1)).toMatchObject({
        retirementSafe: false,
        shardsMissing: 256,
        remainingDevices: 1,
      });
      expect((await relay.advance(k2and1)).retirementSafe).toBe(true);
      expect(await relay.tokenOf(first, k2)).toBe("first");

      // Everything is sealed with k2 now, and k1 is active again.
      expect(await relay.tokenOf(first, k1and2)).toBe("first");
      expect(await relay.verify(k1and2)).toMatchObject({
        retirementSafe: false,
        shardsMissing: 256,
        remainingDevices: 2,
      });
      expect((await relay.advance(k1and2)).retirementSafe).toBe(true);
      expect(await relay.tokenOf(first, k1)).toBe("first");
      expect(await relay.tokenOf(second, k1)).toBe("second");
    });

    it("isn't done for another target key, even with nothing stored", async () => {
      expect((await relay.advance(boxes.k1and2)).retirementSafe).toBe(true);
      expect(await relay.verify(boxes.k2and1)).toMatchObject({
        retirementSafe: false,
        shardsMissing: 256,
        remainingDevices: 0,
        remainingPending: 0,
      });
    });

    it("notices what an old writer stores after completion", async () => {
      const { k1, k2, k2and1 } = boxes;
      expect((await relay.advance(k2and1)).retirementSafe).toBe(true);
      const late = await relay.beginEnrollment(await k1.seal("late", "fcm"));
      expect(await relay.verify(k2and1)).toMatchObject({
        retirementSafe: false,
        shardsComplete: 255,
        shardsInProgress: 1,
        remainingPending: 1,
      });
      await late.complete();
      expect(await relay.verify(k2and1)).toMatchObject({
        retirementSafe: false,
        shardsInProgress: 1,
        remainingDevices: 1,
      });
      // Reading the batch already takes the completion back.
      const rotation = relay.rotation.rotationOf(relay.name);
      await rotation.readBatch("k2", 1, relay.now);
      expect((await rotation.inspect("k2")).checkpoint).toMatchObject({
        status: "in_progress",
        devicesRemaining: 1,
        completedAt: null,
      });
      expect((await relay.advance(k2and1)).retirementSafe).toBe(true);
      expect(await relay.tokenOf(late.deviceId, k2)).toBe("late");
    });

    it("remembers when a shard was completed", async () => {
      const rotation = relay.rotation.rotationOf(relay.name);
      await relay.advance(boxes.k1);
      relay.now += 1_000;
      await rotation.readBatch("k1", 1, relay.now);
      expect((await rotation.inspect("k1")).checkpoint).toMatchObject({
        status: "complete",
        completedAt: start,
        updatedAt: start + 1_000,
      });
    });

    it("is blocked by an unknown key until the keyring has it", async () => {
      const { k1, k2, k2and1, k3 } = boxes;
      const sealed = await k3.seal("unknown", "fcm");
      const unknown = await relay.enroll(sealed);
      const known = await relay.enroll(await k1.seal("known", "fcm"));
      for (let sweep = 0; sweep < 2; sweep++) {
        expect(await relay.advance(k2and1)).toMatchObject({
          retirementSafe: false,
          shardsComplete: 255,
          shardsBlocked: 1,
          remainingDevices: 1,
          failedRows: 1,
          unknownKeyIds: ["k3"],
        });
      }
      expect((await relay.destination(unknown)).sealedToken).toBe(sealed);
      expect(await relay.tokenOf(known, k2)).toBe("known");

      expect(await relay.advance(await openBox("k2", "k3"))).toMatchObject({
        retirementSafe: true,
        failedRows: 0,
        unknownKeyIds: [],
      });
      expect(await relay.tokenOf(unknown, k2)).toBe("unknown");
    });

    it("is blocked by unreadable tokens, and never touches them", async () => {
      const { k1, k2, k2and1 } = boxes;
      const good = await k1.seal("good", "fcm");
      const bad = [
        "garbage",
        good.replace("v2.", "v1."),
        good.slice(0, -4),
        // Of the other provider.
        await k1.seal("other", "apns"),
      ] as SealedToken[];
      const devices = [];
      for (const sealed of bad) devices.push(await relay.enroll(sealed));
      await relay.beginEnrollment("garbage" as SealedToken);
      const readable = [];
      for (const token of ["a", "b", "c"]) {
        readable.push(await relay.enroll(await k1.seal(token, "fcm")));
      }
      // Batches of one, so that failures would hold up the rest if they could.
      for (let sweep = 0; sweep < 2; sweep++) {
        expect(await relay.advance(k2and1, { batchSize: 1 })).toMatchObject({
          retirementSafe: false,
          shardsBlocked: 1,
          remainingDevices: 4,
          remainingPending: 1,
          failedRows: 5,
          unknownKeyIds: [],
        });
      }
      const tokens = readable.map((device) => relay.tokenOf(device, k2));
      expect(await Promise.all(tokens)).toEqual(["a", "b", "c"]);
      for (const [index, device] of devices.entries()) {
        const { sealedToken } = await relay.destination(device);
        expect(sealedToken).toBe(bad[index]);
        await relay.shard.revokeDevice(device);
      }
      // The pending one is left, until it expires.
      expect((await relay.advance(k2and1)).failedRows).toBe(1);
      relay.now += 60_000;
      expect((await relay.advance(k2and1)).retirementSafe).toBe(true);
    });

    it("goes on where the last sweep stopped", async () => {
      const { k1, k2and1 } = boxes;
      expect((await relay.advance(k2and1)).retirementSafe).toBe(true);
      for (let count = 0; count < 5; count++) {
        await relay.enroll(await k1.seal("token", "fcm"));
      }
      const limits = { batchSize: 2, maxBatches: 1 };
      const remaining = [];
      for (let sweep = 0; sweep < 3; sweep++) {
        remaining.push((await relay.advance(k2and1, limits)).remainingDevices);
      }
      expect(remaining).toEqual([3, 1, 0]);
      expect((await relay.verify(k2and1)).retirementSafe).toBe(true);
    });

    it("tells similar key IDs apart", async () => {
      const others = ["kx1", "K_1"] as const;
      for (const id of others) {
        await relay.enroll(await (await openBox(id)).seal(id, "fcm"));
      }
      const box = await openBox("k_1", ...others);
      expect((await relay.verify(box)).remainingDevices).toBe(2);
      expect((await relay.advance(box)).retirementSafe).toBe(true);
      expect(relay.events).toMatchObject([{ rowsRewrapped: 2 }]);
    });

    it("isn't done if an enrollment completes during the sweep", async () => {
      const { k1, k2, k2and1 } = boxes;
      const { deviceId, complete } = await relay.beginEnrollment(
        await k1.seal("racing", "fcm"),
      );
      expect(await relay.advance(duringRewrap(k2and1, complete))).toMatchObject({
        retirementSafe: false,
        shardsInProgress: 1,
        remainingDevices: 1,
        remainingPending: 0,
      });
      expect((await relay.advance(k2and1)).retirementSafe).toBe(true);
      expect(await relay.tokenOf(deviceId, k2)).toBe("racing");
    });

    it.each(["k1", "k2"] as const)(
      "never undoes a token rotation during the sweep, sealed with %s",
      async (key) => {
        const { k2, k2and1 } = boxes;
        const device = await relay.enroll(await boxes.k1.seal("old", "fcm"));
        const complete = await relay.beginRotation(
          device,
          await boxes[key].seal("new", "fcm"),
        );
        const progress = await relay.advance(duringRewrap(k2and1, complete));
        expect(progress.retirementSafe).toBe(key === "k2");
        expect(progress.remainingDevices).toBe(key === "k2" ? 0 : 1);
        expect(await relay.tokenOf(device, k2and1)).toBe("new");
        expect((await relay.advance(k2and1)).retirementSafe).toBe(true);
        expect(await relay.destination(device)).toMatchObject({
          providerGeneration: 2,
        });
        expect(await relay.tokenOf(device, k2)).toBe("new");
      },
    );

    it("never brings back a device that is revoked during the sweep", async () => {
      const { k1, k2and1 } = boxes;
      const device = await relay.enroll(await k1.seal("revoked", "fcm"));
      const box = duringRewrap(k2and1, () => relay.shard.revokeDevice(device));
      expect((await relay.advance(box)).retirementSafe).toBe(true);
      await expect(relay.destination(device)).rejects.toThrow("revoked");
    });

    it("ignores a sweep that another target key has overtaken", async () => {
      const { k1, k1and2, k2and1 } = boxes;
      const device = await relay.enroll(await k1.seal("token", "fcm"));
      const { sealedToken } = await relay.destination(device);
      const box = duringRewrap(k2and1, () => relay.advance(k1and2));
      expect((await relay.advance(box)).retirementSafe).toBe(false);
      expect((await relay.destination(device)).sealedToken).toBe(sealedToken);
      // The other shards went on to k2, but this one is still done for k1.
      const rotation = relay.rotation.rotationOf(relay.name);
      expect(await rotation.inspect("k1")).toMatchObject({
        checkpoint: { targetKeyId: "k1", status: "complete" },
        devicesRemaining: 0,
      });
    });

    it("counts expired pending proofs until they are deleted", async () => {
      const sealed = await boxes.k3.seal("expired", "fcm");
      await relay.beginEnrollment(sealed, "fcm", start);
      expect((await relay.verify(boxes.k2)).remainingPending).toBe(1);
      expect(await relay.advance(boxes.k2)).toMatchObject({
        retirementSafe: true,
        failedRows: 0,
      });
    });
  });
}
