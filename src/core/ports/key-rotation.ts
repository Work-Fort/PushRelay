import type {
  EpochMillis,
  Provider,
  SealedToken,
  Shard,
} from "../domain/models.js";

/** What holds sealed tokens, in the order in which it is rewrapped. */
export type SealedTable = "pending_proofs" | "devices";

export interface RowPosition {
  readonly table: SealedTable;
  /** The handle hash of a pending proof, or the ID of a device. */
  readonly key: string;
}

/** A row whose token isn't sealed with the target key. */
export interface RewrapCandidate extends RowPosition {
  /** For a rotation, that of its device. Null if there is no such device. */
  readonly provider: Provider | null;
  readonly sealedToken: SealedToken;
}

export interface RewrapBatch {
  /** Empty only if nothing is left to rewrap. */
  readonly rows: readonly RewrapCandidate[];
  /** After which row this batch began. Null at the start of a pass. */
  readonly from: RowPosition | null;
  /** After which row the next batch begins. Null at the end of a pass. */
  readonly next: RowPosition | null;
}

export interface RewrappedRow extends RowPosition {
  /** What was read. The row is only changed if it still has this. */
  readonly sealedToken: SealedToken;
  readonly rewrapped: SealedToken;
}

export interface FailedRow extends RowPosition {
  readonly sealedToken: SealedToken;
  /** Set if the keyring lacks the key, null if the token can't be read. */
  readonly unknownKeyId: string | null;
}

export interface CommitRewrap extends Pick<RewrapBatch, "from" | "next"> {
  readonly targetKeyId: string;
  readonly rewrapped: readonly RewrappedRow[];
  readonly failed: readonly FailedRow[];
  readonly now: EpochMillis;
}

export type RotationStatus = "in_progress" | "complete" | "blocked";

/** Durable state of a shard's rewrap, as of `updatedAt`. */
export interface RotationCheckpoint {
  readonly targetKeyId: string;
  readonly status: RotationStatus;
  readonly devicesRemaining: number;
  readonly pendingRemaining: number;
  /** Of the remaining rows, those that the current or last pass couldn't open. */
  readonly failedRows: number;
  readonly unknownKeyIds: readonly string[];
  readonly updatedAt: EpochMillis;
  readonly completedAt: EpochMillis | null;
}

export interface ShardInspection {
  /** Null if the shard was never swept. May be for another target key. */
  readonly checkpoint: RotationCheckpoint | null;
  /** Counted now, for the target key that was asked for. */
  readonly devicesRemaining: number;
  readonly pendingRemaining: number;
}

/**
 * The rewrap of one shard. Like in ShardStorePort, each method is one atomic
 * step. The encryption happens between `readBatch` and `commit`, so everything
 * else may change the shard meanwhile.
 *
 * test/support/key-rotation-contract.ts has the tests for implementations.
 */
export interface ShardKeyRotationPort {
  /**
   * Deletes expired pending proofs, updates the checkpoint and reads the next
   * rows that the target key didn't seal: pending proofs first, because
   * completing one moves its token into a device. Continues the pass of the
   * last commit, or starts a new one.
   */
  readBatch(
    targetKeyId: string,
    limit: number,
    now: EpochMillis,
  ): Promise<RewrapBatch>;

  /**
   * Replaces each token that is still the one that was read, and updates the
   * checkpoint. Returns how many it replaced. No effect if a sweep for another
   * target key has begun since the batch was read.
   */
  commit(input: CommitRewrap): Promise<number>;

  /** Only reads. */
  inspect(targetKeyId: string): Promise<ShardInspection>;
}

export interface KeyRotationStorePort {
  rotationOf(shard: Shard): ShardKeyRotationPort;
  /** The shard that a sweep did last, so that the next one goes on after it. */
  loadCursor(): Promise<Shard | null>;
  saveCursor(shard: Shard): Promise<void>;
}
