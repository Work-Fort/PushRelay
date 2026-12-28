import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  allShards,
  parseShardSnapshot,
  SnapshotError,
  withoutRevoked,
  type Shard,
  type ShardSnapshot,
  type SnapshotPort,
} from "../../core/index.js";

const fileOf = (directory: string, shard: Shard) =>
  join(directory, `${shard}.json`);

const concurrency = 8;

/** Does a few shards at a time. After a failure it begins no others. */
async function forEachShard(work: (shard: Shard) => Promise<void>) {
  const queue = [...allShards];
  const workNext = async () => {
    try {
      for (let shard = queue.shift(); shard; shard = queue.shift()) {
        await work(shard);
      }
    } catch (error) {
      queue.length = 0;
      throw error;
    }
  };
  const results = await Promise.allSettled(
    Array.from({ length: concurrency }, workNext),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

/** Writes every shard to a file of its own, into a new or empty directory. */
export async function exportSnapshots(
  store: Pick<SnapshotPort, "exportShardSnapshot">,
  directory: string,
): Promise<{ readonly shards: number; readonly devices: number }> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Files of two exports together would be no state that ever was.
  if ((await readdir(directory)).length > 0) {
    throw new SnapshotError("the directory for the export is not empty");
  }
  let devices = 0;
  await forEachShard(async (shard) => {
    const snapshot = await store.exportShardSnapshot(shard);
    devices += snapshot.devices.length;
    await writeFile(fileOf(directory, shard), JSON.stringify(snapshot), {
      flag: "wx",
      mode: 0o600,
    });
  });
  return { shards: allShards.length, devices };
}

export interface ImportSummary {
  /** Counts shards without content each time. */
  readonly imported: number;
  /** Shards that had exactly this content already, from an earlier import. */
  readonly unchanged: number;
  /** Shards with other content, which were left as they are. */
  readonly conflicts: readonly Shard[];
  readonly devices: number;
  /** Devices left out because they are revoked. */
  readonly revokedDevices: number;
}

/**
 * Imports the files of all shards and reads each back to compare it. Checks all
 * files before it writes anything. After an interruption, call it again.
 */
export async function importSnapshots(
  store: SnapshotPort,
  directory: string,
): Promise<ImportSummary> {
  await forEachShard(async (shard) => {
    await readSnapshot(directory, shard);
  });

  let imported = 0;
  let unchanged = 0;
  let devices = 0;
  let revokedDevices = 0;
  const conflicts: Shard[] = [];
  await forEachShard(async (shard) => {
    const snapshot = await readSnapshot(directory, shard);
    const result = await store.importShardSnapshot(shard, snapshot);
    const matches = holds(await store.exportShardSnapshot(shard), snapshot);
    if (result.kind === "imported") {
      if (!matches) {
        throw new SnapshotError(`shard ${shard} differs after its import`);
      }
      imported += 1;
      devices += result.devices;
      revokedDevices += result.revokedDevices;
    } else if (matches) {
      unchanged += 1;
    } else {
      conflicts.push(shard);
    }
  });
  conflicts.sort();
  return { imported, unchanged, conflicts, devices, revokedDevices };
}

async function readSnapshot(
  directory: string,
  shard: Shard,
): Promise<ShardSnapshot> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(fileOf(directory, shard), "utf8"));
  } catch {
    // Without the cause, whose message may quote the file.
    throw new SnapshotError(`${shard}.json is missing or isn't JSON`);
  }
  try {
    return parseShardSnapshot(value, shard);
  } catch (error) {
    if (!(error instanceof SnapshotError)) throw error;
    throw new SnapshotError(`${shard}.json: ${error.message}`);
  }
}

/**
 * Whether a store has what a snapshot says, but for devices revoked in either
 * and the progress of the key rotation. A running relay updates that, and it
 * decides nothing without counting anew.
 */
function holds(stored: ShardSnapshot, snapshot: ShardSnapshot): boolean {
  const expected = withoutRevoked(snapshot, stored.revoked_devices);
  return isDeepStrictEqual(comparable(stored), comparable(expected));
}

const comparable = (snapshot: ShardSnapshot): ShardSnapshot => ({
  ...snapshot,
  key_rotation_state: null,
  revoked_devices: [...snapshot.revoked_devices].sort(),
});
