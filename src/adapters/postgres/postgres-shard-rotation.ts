import type { PoolClient } from "pg";
import {
  nextCheckpoint,
  sealedTokenPrefix,
  type CommitRewrap,
  type EpochMillis,
  type RewrapBatch,
  type RewrapCandidate,
  type RotationCheckpoint,
  type RotationStatus,
  type RowPosition,
  type SealedTable,
  type ShardInspection,
  type ShardKeyRotationPort,
} from "../../core/index.js";
import type { PostgresShardAccess } from "./shard-access.js";

const keyColumns: Record<SealedTable, string> = {
  devices: "device_id",
  pending_proofs: "handle_hash",
};

/** The rewrap of one shard. The encryption happens between its transactions. */
export class PostgresShardRotation implements ShardKeyRotationPort {
  constructor(private readonly access: PostgresShardAccess) {}

  readBatch(
    targetKeyId: string,
    limit: number,
    now: EpochMillis,
  ): Promise<RewrapBatch> {
    return this.access.write(async (client) => {
      await client.query(
        "DELETE FROM pending_proofs WHERE shard = $1 AND expires_at <= $2",
        [this.access.shard, now],
      );
      const { checkpoint, position } = await this.#read(client, targetKeyId);
      const previous =
        checkpoint?.targetKeyId === targetKeyId ? checkpoint : null;
      let from = previous && position;
      await this.#save(
        client,
        {
          targetKeyId,
          failedRows: previous?.failedRows ?? 0,
          unknownKeyIds: previous?.unknownKeyIds ?? [],
          updatedAt: now,
        },
        from,
      );

      // One more than asked for, to know whether the pass ends here.
      let rows = await this.#candidates(client, targetKeyId, from, limit + 1);
      if (rows.length === 0 && from) {
        from = null;
        rows = await this.#candidates(client, targetKeyId, from, limit + 1);
      }
      const batch = rows.slice(0, limit);
      const last = batch.at(-1);
      const next =
        last && rows.length > limit
          ? { table: last.table, key: last.key }
          : null;
      return { rows: batch, from, next };
    });
  }

  commit(input: CommitRewrap): Promise<number> {
    return this.access.write(async (client) => {
      const { checkpoint: previous } = await this.#read(
        client,
        input.targetKeyId,
      );
      if (previous?.targetKeyId !== input.targetKeyId) return 0;

      let count = 0;
      const stillFailed = new Set<string>();
      for (const table of ["pending_proofs", "devices"] as const) {
        const key = keyColumns[table];
        const rewrapped = input.rewrapped.filter((row) => row.table === table);
        const swapped = await client.query(
          `UPDATE ${table} AS stored SET sealed_token = r.rewrapped
           FROM unnest($2::text[], $3::text[], $4::text[])
             AS r(key, sealed_token, rewrapped)
           WHERE stored.shard = $1 AND stored.${key} = r.key
             AND stored.sealed_token = r.sealed_token`,
          [
            this.access.shard,
            rewrapped.map((row) => row.key),
            rewrapped.map((row) => row.sealedToken),
            rewrapped.map((row) => row.rewrapped),
          ],
        );
        count += swapped.rowCount ?? 0;

        const failed = input.failed.filter((row) => row.table === table);
        const { rows } = await client.query<{ key: string }>(
          `SELECT r.key FROM ${table} AS stored
           JOIN unnest($2::text[], $3::text[]) AS r(key, sealed_token)
             ON stored.${key} = r.key AND stored.sealed_token = r.sealed_token
           WHERE stored.shard = $1`,
          [
            this.access.shard,
            failed.map((row) => row.key),
            failed.map((row) => row.sealedToken),
          ],
        );
        for (const row of rows) stillFailed.add(`${table} ${row.key}`);
      }
      const failed = input.failed.filter((row) =>
        stillFailed.has(`${row.table} ${row.key}`),
      );
      const earlier = input.from === null ? null : previous;
      await this.#save(
        client,
        {
          targetKeyId: input.targetKeyId,
          failedRows: (earlier?.failedRows ?? 0) + failed.length,
          unknownKeyIds: [
            ...(earlier?.unknownKeyIds ?? []),
            ...failed.flatMap(({ unknownKeyId }) => unknownKeyId ?? []),
          ],
          updatedAt: input.now,
        },
        input.next,
      );
      return count;
    });
  }

  async inspect(targetKeyId: string): Promise<ShardInspection> {
    const { position: _, ...inspection } = await this.#read(
      this.access.pool,
      targetKeyId,
    );
    return inspection;
  }

  /** One statement, so that the counts and the checkpoint fit together. */
  async #read(
    client: Pick<PoolClient, "query">,
    targetKeyId: string,
  ): Promise<ShardInspection & { readonly position: RowPosition | null }> {
    const { rows } = await client.query<StateRow>(
      `SELECT state.*,
         (SELECT count(*) FROM devices
          WHERE shard = $1 AND (${notInRange})) AS devices_now,
         (SELECT count(*) FROM pending_proofs
          WHERE shard = $1 AND (${notInRange})) AS pending_now
       FROM (SELECT) AS one
       LEFT JOIN key_rotation_state AS state ON state.shard = $1`,
      [this.access.shard, ...keyRange(targetKeyId)],
    );
    const row = rows[0];
    if (!row) throw new Error("no answer from the database");
    const { position_table: table, position_key: key } = row;
    return {
      devicesRemaining: Number(row.devices_now),
      pendingRemaining: Number(row.pending_now),
      checkpoint:
        row.target_kid === null
          ? null
          : {
              targetKeyId: row.target_kid,
              status: row.status,
              devicesRemaining: Number(row.devices_remaining),
              pendingRemaining: Number(row.pending_remaining),
              failedRows: Number(row.failed_rows),
              unknownKeyIds: row.unknown_kids,
              updatedAt: Number(row.updated_at),
              completedAt:
                row.completed_at === null ? null : Number(row.completed_at),
            },
      position: table !== null && key !== null ? { table, key } : null,
    };
  }

  /** Counts the rows anew, so call it after changing them. */
  async #save(
    client: PoolClient,
    current: Pick<
      RotationCheckpoint,
      "targetKeyId" | "failedRows" | "unknownKeyIds" | "updatedAt"
    >,
    position: RowPosition | null,
  ): Promise<void> {
    const { checkpoint, devicesRemaining, pendingRemaining } = await this.#read(
      client,
      current.targetKeyId,
    );
    const next = nextCheckpoint(checkpoint, {
      ...current,
      devicesRemaining,
      pendingRemaining,
    });
    await client.query(
      `INSERT INTO key_rotation_state (shard, target_kid, status,
         devices_remaining, pending_remaining, failed_rows, unknown_kids,
         updated_at, completed_at, position_table, position_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (shard) DO UPDATE SET
         target_kid = excluded.target_kid,
         status = excluded.status,
         devices_remaining = excluded.devices_remaining,
         pending_remaining = excluded.pending_remaining,
         failed_rows = excluded.failed_rows,
         unknown_kids = excluded.unknown_kids,
         updated_at = excluded.updated_at,
         completed_at = excluded.completed_at,
         position_table = excluded.position_table,
         position_key = excluded.position_key`,
      [
        this.access.shard,
        next.targetKeyId,
        next.status,
        next.devicesRemaining,
        next.pendingRemaining,
        next.failedRows,
        next.unknownKeyIds,
        next.updatedAt,
        next.completedAt,
        position?.table ?? null,
        position?.key ?? null,
      ],
    );
  }

  /** Rows that the key didn't seal: pending proofs first, each table by key. */
  async #candidates(
    client: PoolClient,
    targetKeyId: string,
    from: RowPosition | null,
    limit: number,
  ): Promise<RewrapCandidate[]> {
    const range = keyRange(targetKeyId);
    const pending =
      from?.table === "devices"
        ? []
        : (
            await client.query<RewrapCandidate>(
              `SELECT 'pending_proofs' AS "table", handle_hash AS key,
                 coalesce(provider, (SELECT provider FROM devices
                   WHERE devices.shard = $1
                     AND devices.device_id = pending_proofs.device_id))
                   AS provider,
                 sealed_token AS "sealedToken"
               FROM pending_proofs
               WHERE shard = $1 AND (${notInRange}) AND handle_hash > $4
               ORDER BY handle_hash LIMIT $5`,
              [this.access.shard, ...range, from?.key ?? "", limit],
            )
          ).rows;
    const devices = await client.query<RewrapCandidate>(
      `SELECT 'devices' AS "table", device_id AS key, provider,
         sealed_token AS "sealedToken"
       FROM devices
       WHERE shard = $1 AND (${notInRange}) AND device_id > $4
       ORDER BY device_id LIMIT $5`,
      [
        this.access.shard,
        ...range,
        from?.table === "devices" ? from.key : "",
        limit - pending.length,
      ],
    );
    return [...pending, ...devices.rows];
  }
}

/** Not LIKE, which takes the "_" of a key ID for any character. */
const notInRange =
  "substr(sealed_token, 1, 36) < $2 OR substr(sealed_token, 1, 36) >= $3";

/** From the key's prefix to the first text after all that start with it. */
function keyRange(targetKeyId: string): [string, string] {
  const prefix = sealedTokenPrefix(targetKeyId);
  // "/" comes right after the "." at the end.
  return [prefix, `${prefix.slice(0, -1)}/`];
}

/** `pg` gives a bigint as text. The checkpoint's columns may all be null. */
interface StateRow {
  target_kid: string | null;
  status: RotationStatus;
  devices_remaining: string;
  pending_remaining: string;
  failed_rows: string;
  unknown_kids: string[];
  updated_at: string;
  completed_at: string | null;
  position_table: SealedTable | null;
  position_key: string | null;
  devices_now: string;
  pending_now: string;
}
