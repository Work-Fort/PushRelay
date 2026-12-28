import { allShards } from "../crypto/opaque-token.js";
import { UnknownKeyError } from "../domain/errors.js";
import type { EpochMillis, Shard } from "../domain/models.js";
import type {
  ClockPort,
  EventPort,
  FailedRow,
  KeyRotationProgress,
  KeyRotationStorePort,
  RewrappedRow,
  SecretBoxPort,
  ShardInspection,
  ShardKeyRotationPort,
} from "../ports/index.js";

export interface KeyRotationDeps {
  readonly store: KeyRotationStorePort;
  readonly secretBox: SecretBoxPort;
  readonly clock: ClockPort;
  readonly events: EventPort;
}

export interface SweepLimits {
  /** Rows of one shard that are rewrapped together. */
  readonly batchSize: number;
  /** Batches of all shards together. Each takes two calls to the store. */
  readonly maxBatches: number;
}

/**
 * With the two verifications of 256 calls each, a sweep stays below the 1000
 * calls to Durable Objects that Cloudflare allows an invocation at least.
 */
const defaultLimits: SweepLimits = { batchSize: 100, maxBatches: 200 };

const verifyConcurrency = 6;
const batchesPerCursorSave = 20;

/**
 * Seals a bounded number of stored tokens again with the active key, and reports
 * how far that is for all shards. Call it again and again: it goes on where the
 * last call stopped, and finds what was stored with an old key since.
 */
export async function advanceKeyRotation(
  deps: KeyRotationDeps,
  limits: Partial<SweepLimits> = {},
): Promise<KeyRotationProgress> {
  const before = await inspectShards(deps);
  const rowsRewrapped = before.progress.retirementSafe
    ? 0
    : await sweep(deps, before.unfinished, { ...defaultLimits, ...limits });
  const progress = before.progress.retirementSafe
    ? before.progress
    : await verifyKeyRotation(deps);
  deps.events.report({ type: "key_rotation", ...progress, rowsRewrapped });
  return progress;
}

/**
 * Asks every shard for its checkpoint and counts its rows anew. Changes nothing.
 * The checkpoints alone wouldn't do: an old deployment may still have stored
 * something with an old key after them.
 */
export async function verifyKeyRotation(
  deps: Pick<KeyRotationDeps, "store" | "secretBox" | "events">,
): Promise<KeyRotationProgress> {
  return (await inspectShards(deps)).progress;
}

async function inspectShards({
  store,
  secretBox,
  events,
}: Pick<KeyRotationDeps, "store" | "secretBox" | "events">) {
  const targetKeyId = secretBox.activeKeyId;
  const groups = { complete: 0, missing: 0, in_progress: 0, blocked: 0 };
  const unfinished = new Set<Shard>();
  const unknownKeyIds = new Set<string>();
  let remainingDevices = 0;
  let remainingPending = 0;
  let failedRows = 0;

  const queue = allShards.values();
  const inspectNext = async () => {
    for (const shard of queue) {
      let inspection: ShardInspection | null = null;
      try {
        inspection = await store.rotationOf(shard).inspect(targetKeyId);
      } catch (error) {
        reportError(events, error);
      }
      const group = inspection ? groupOf(inspection, targetKeyId) : "missing";
      groups[group] += 1;
      if (group !== "complete") unfinished.add(shard);
      if (!inspection) continue;
      remainingDevices += inspection.devicesRemaining;
      remainingPending += inspection.pendingRemaining;
      if (group === "missing") continue;
      failedRows += inspection.checkpoint?.failedRows ?? 0;
      for (const id of inspection.checkpoint?.unknownKeyIds ?? []) {
        unknownKeyIds.add(id);
      }
    }
  };
  await Promise.all(Array.from({ length: verifyConcurrency }, inspectNext));

  const progress: KeyRotationProgress = {
    targetKeyId,
    retirementSafe:
      groups.complete === allShards.length &&
      remainingDevices === 0 &&
      remainingPending === 0 &&
      failedRows === 0,
    shardsTotal: allShards.length,
    shardsComplete: groups.complete,
    shardsMissing: groups.missing,
    shardsInProgress: groups.in_progress,
    shardsBlocked: groups.blocked,
    remainingDevices,
    remainingPending,
    failedRows,
    unknownKeyIds: [...unknownKeyIds].sort(),
  };
  return { progress, unfinished };
}

function groupOf(
  { checkpoint, devicesRemaining, pendingRemaining }: ShardInspection,
  targetKeyId: string,
): "complete" | "missing" | "in_progress" | "blocked" {
  if (checkpoint?.targetKeyId !== targetKeyId) return "missing";
  if (checkpoint.status !== "complete") return checkpoint.status;
  return devicesRemaining + pendingRemaining === 0 ? "complete" : "in_progress";
}

/** One batch of each shard in turn, so that a large shard can't hold up others. */
async function sweep(
  { store, secretBox, clock, events }: KeyRotationDeps,
  unfinished: ReadonlySet<Shard>,
  { batchSize, maxBatches }: SweepLimits,
): Promise<number> {
  const cursor = await store.loadCursor();
  const start = cursor === null ? 0 : allShards.indexOf(cursor) + 1;
  const queue = [
    ...allShards.slice(start),
    ...allShards.slice(0, start),
  ].filter((shard) => unfinished.has(shard));

  let rowsRewrapped = 0;
  for (let batch = 1; batch <= maxBatches; batch++) {
    const shard = queue.shift();
    if (shard === undefined) break;
    try {
      const result = await rewrapBatch(
        store.rotationOf(shard),
        secretBox,
        batchSize,
        clock.now(),
      );
      rowsRewrapped += result.rewrapped;
      if (result.more) queue.push(shard);
    } catch (error) {
      // The shard stays unfinished, and the others get their turn.
      reportError(events, error);
    }
    // Also in between, in case the platform ends the sweep early.
    if (
      batch % batchesPerCursorSave === 0 ||
      batch === maxBatches ||
      queue.length === 0
    ) {
      await store.saveCursor(shard);
    }
  }
  return rowsRewrapped;
}

/** `more` is false at the end of a pass, even if some rows failed. */
async function rewrapBatch(
  store: ShardKeyRotationPort,
  secretBox: SecretBoxPort,
  batchSize: number,
  now: EpochMillis,
): Promise<{ readonly rewrapped: number; readonly more: boolean }> {
  const targetKeyId = secretBox.activeKeyId;
  const { rows, from, next } = await store.readBatch(
    targetKeyId,
    batchSize,
    now,
  );
  if (rows.length === 0) return { rewrapped: 0, more: false };

  const rewrapped: RewrappedRow[] = [];
  const failed: FailedRow[] = [];
  for (const { table, key, provider, sealedToken } of rows) {
    const row = { table, key, sealedToken };
    if (provider === null) {
      failed.push({ ...row, unknownKeyId: null });
      continue;
    }
    let token: string;
    try {
      token = await secretBox.open(sealedToken, provider);
    } catch (error) {
      const unknownKeyId =
        error instanceof UnknownKeyError ? error.keyId : null;
      failed.push({ ...row, unknownKeyId });
      continue;
    }
    rewrapped.push({ ...row, rewrapped: await secretBox.seal(token, provider) });
  }
  return {
    rewrapped: await store.commit({
      targetKeyId,
      from,
      next,
      rewrapped,
      failed,
      now,
    }),
    more: next !== null,
  };
}

function reportError(events: EventPort, error: unknown): void {
  events.report({
    type: "internal_error",
    route: "scheduled",
    errorName: error instanceof Error ? error.name : "unknown",
  });
}
