import type { Shard } from "../domain/models.js";
import type { ShardSnapshot } from "../domain/shard-snapshot.js";

export type ImportResult =
  | {
      readonly kind: "imported";
      readonly devices: number;
      /** Devices left out because they are revoked. */
      readonly revokedDevices: number;
    }
  /** The shard already has content. Nothing was changed. */
  | { readonly kind: "not_empty" };

/**
 * Moves shards between stores. For the operator only: never make it reachable
 * over the relay's HTTP API.
 *
 * test/support/snapshot-contract.ts has the tests for implementations.
 */
export interface SnapshotPort {
  /**
   * The shard as of one moment. Throws a SnapshotError if it holds anything that
   * isn't hashed or sealed as it should be.
   */
  exportShardSnapshot(shard: Shard): Promise<ShardSnapshot>;

  /**
   * Puts a snapshot into an empty shard, in one atomic step. Only an empty one,
   * because an older snapshot would undo revocations, rotations and used proofs.
   * Leaves out devices that were ever revoked here or where it comes from.
   * Throws a SnapshotError, without effect, if the snapshot isn't a valid one of
   * this shard.
   */
  importShardSnapshot(shard: Shard, snapshot: unknown): Promise<ImportResult>;
}
