import type {
  CommitRewrap,
  EpochMillis,
  KeyRotationStorePort,
  RewrapBatch,
  Shard,
  ShardInspection,
  ShardKeyRotationPort,
} from "../../core/index.js";
import { shardObjectName } from "./durable-object-store.js";
import type { KeyRotationObject } from "./key-rotation-object.js";
import type { RelayStoreObject } from "./relay-store-object.js";

/** Rewraps the RelayStoreObjects, with one KeyRotationObject for the cursor. */
export class DurableObjectKeyRotationStore implements KeyRotationStorePort {
  constructor(
    private readonly shards: DurableObjectNamespace<RelayStoreObject>,
    private readonly cursor: DurableObjectNamespace<KeyRotationObject>,
  ) {}

  rotationOf(shard: Shard): ShardKeyRotationPort {
    // A new stub each time: one that has thrown may stay broken.
    const object = () =>
      this.shards.get(this.shards.idFromName(shardObjectName(shard)));
    return {
      readBatch: async (
        targetKeyId: string,
        limit: number,
        now: EpochMillis,
      ): Promise<RewrapBatch> =>
        object().readRewrapBatch(targetKeyId, limit, now),
      commit: async (input: CommitRewrap): Promise<number> =>
        object().commitRewrap(input),
      inspect: async (targetKeyId: string): Promise<ShardInspection> =>
        object().inspectRotation(targetKeyId),
    };
  }

  async loadCursor(): Promise<Shard | null> {
    return this.#cursorObject.loadCursor();
  }

  async saveCursor(shard: Shard): Promise<void> {
    await this.#cursorObject.saveCursor(shard);
  }

  get #cursorObject(): DurableObjectStub<KeyRotationObject> {
    return this.cursor.get(this.cursor.idFromName("cursor"));
  }
}
