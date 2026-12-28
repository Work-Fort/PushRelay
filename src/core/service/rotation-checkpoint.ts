import type { RotationCheckpoint } from "../ports/key-rotation.js";

const maxUnknownKeyIds = 16;

/**
 * The next checkpoint of a shard. Every row that couldn't be opened is also a
 * remaining one, so a shard with any such row is never complete.
 */
export function nextCheckpoint(
  previous: RotationCheckpoint | null,
  current: Pick<
    RotationCheckpoint,
    | "targetKeyId"
    | "devicesRemaining"
    | "pendingRemaining"
    | "failedRows"
    | "unknownKeyIds"
    | "updatedAt"
  >,
): RotationCheckpoint {
  const { targetKeyId, updatedAt } = current;
  if (current.devicesRemaining + current.pendingRemaining > 0) {
    return {
      ...current,
      status: current.failedRows > 0 ? "blocked" : "in_progress",
      unknownKeyIds: [...new Set(current.unknownKeyIds)].slice(
        0,
        maxUnknownKeyIds,
      ),
      completedAt: null,
    };
  }
  const wasComplete =
    previous?.targetKeyId === targetKeyId && previous.status === "complete";
  return {
    ...current,
    status: "complete",
    failedRows: 0,
    unknownKeyIds: [],
    completedAt: wasComplete ? previous.completedAt : updatedAt,
  };
}
