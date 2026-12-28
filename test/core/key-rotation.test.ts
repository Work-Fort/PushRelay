import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/index.js";
import {
  advanceKeyRotation,
  type KeyRotationStorePort,
  type RelayEvent,
} from "../../src/core/index.js";
import { openBox } from "../support/keyrings.js";

const setUp = async (change: Partial<KeyRotationStorePort> = {}) => {
  const memory = new MemoryStore();
  const events: RelayEvent[] = [];
  const store: KeyRotationStorePort = {
    rotationOf: (shard) => memory.rotationOf(shard),
    loadCursor: () => memory.loadCursor(),
    saveCursor: (shard) => memory.saveCursor(shard),
    ...change,
  };
  const deps = {
    store,
    secretBox: await openBox("k1"),
    clock: { now: () => 0 },
    events: { report: (event: RelayEvent) => events.push(event) },
  };
  return { memory, events, deps };
};

describe("advanceKeyRotation", () => {
  it("covers all shards in several sweeps, by default in two", async () => {
    const { deps } = await setUp();
    const complete = [];
    for (let sweep = 0; sweep < 3; sweep++) {
      const { shardsComplete, shardsMissing, retirementSafe } =
        await advanceKeyRotation(deps, { maxBatches: 100 });
      expect(shardsMissing).toBe(256 - shardsComplete);
      expect(retirementSafe).toBe(shardsComplete === 256);
      complete.push(shardsComplete);
    }
    expect(complete).toEqual([100, 200, 256]);

    const { deps: other } = await setUp();
    expect((await advanceKeyRotation(other)).retirementSafe).toBe(false);
    expect((await advanceKeyRotation(other)).retirementSafe).toBe(true);
  });

  it("stays below 1000 calls to the store", async () => {
    let calls = 0;
    const { memory, deps } = await setUp();
    const count = <T extends object>(target: T): T =>
      new Proxy(target, {
        get: (object, name) => {
          const method = Reflect.get(object, name) as (...a: unknown[]) => unknown;
          return (...args: unknown[]) => {
            if (name !== "rotationOf") calls += 1;
            const result = method.apply(object, args);
            return name === "rotationOf" ? count(result as object) : result;
          };
        },
      });
    const secretBox = await openBox("k1");
    for (const shard of ["00", "40", "80"]) {
      // Enough unreadable rows to use up the batches.
      for (let row = 0; row < 15_000; row++) {
        await memory.forShard(shard as never).createPending({
          purpose: "enrollment",
          provider: "fcm",
          handleHash: `${row}` as never,
          challengeHash: "c" as never,
          sealedToken: "garbage" as never,
          expiresAt: 1,
        });
      }
    }
    // Two sweeps to get to where only the large shards are left.
    await advanceKeyRotation({ ...deps, secretBox });
    await advanceKeyRotation({ ...deps, secretBox });
    await advanceKeyRotation({ ...deps, secretBox, store: count(memory) });
    expect(calls).toBeGreaterThan(900);
    expect(calls).toBeLessThan(1_000);
  });

  it("gives every shard its turn if one always fails", async () => {
    const { memory, events, deps } = await setUp({
      rotationOf: (shard) => {
        if (shard === "00") throw new TypeError("secret");
        return memory.rotationOf(shard);
      },
    });
    for (let sweep = 0; sweep < 6; sweep++) {
      await advanceKeyRotation(deps, { maxBatches: 50 });
    }
    expect(events.at(-1)).toMatchObject({
      type: "key_rotation",
      retirementSafe: false,
      shardsComplete: 255,
      shardsMissing: 1,
    });
    expect(events).toContainEqual({
      type: "internal_error",
      route: "scheduled",
      errorName: "TypeError",
    });
    expect(JSON.stringify(events)).not.toContain("secret");
  });
});
