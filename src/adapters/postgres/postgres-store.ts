import type { Pool, PoolClient, QueryResultRow } from "pg";
import {
  allShards,
  parseShardSnapshot,
  shardSnapshotVersion,
  withoutRevoked,
  type BeginWake,
  type BeginWakeResult,
  type ClaimProof,
  type ClockPort,
  type CompleteEnrollment,
  type CompleteRotation,
  type CompletionResult,
  type Device,
  type EpochMillis,
  type FinishWake,
  type ImportResult,
  type KeyRotationStorePort,
  type PendingProof,
  type Permission,
  type Provider,
  type Registration,
  type RotationResult,
  type SealedToken,
  type SecretHash,
  type Shard,
  type ShardKeyRotationPort,
  type ShardSnapshot,
  type ShardStorePort,
  type SnapshotPort,
  type StorePort,
  type WakeGrant,
} from "../../core/index.js";
import { systemClock } from "../system-clock.js";
import { PostgresShardRotation } from "./postgres-shard-rotation.js";
import { PostgresShardAccess } from "./shard-access.js";

const refused: CompletionResult = { kind: "refused" };

/**
 * The relay's state in PostgreSQL, in the tables of `migrate`. Use a pool of
 * `createPool` that is connected to the primary: a replica lags behind, and
 * would accept what was revoked or used already.
 */
export class PostgresStore
  implements StorePort, KeyRotationStorePort, SnapshotPort
{
  constructor(
    private readonly pool: Pool,
    private readonly clock: ClockPort = systemClock,
  ) {}

  forShard(shard: Shard, permission?: Permission): ShardStorePort {
    return new PostgresShard(
      new PostgresShardAccess(
        this.pool,
        shard,
        permission && { permission, clock: this.clock },
      ),
    );
  }

  rotationOf(shard: Shard): ShardKeyRotationPort {
    return new PostgresShardRotation(new PostgresShardAccess(this.pool, shard));
  }

  async loadCursor(): Promise<Shard | null> {
    const { rows } = await this.pool.query<{ shard: Shard }>(
      "SELECT shard FROM key_rotation_cursor",
    );
    return rows[0]?.shard ?? null;
  }

  async saveCursor(shard: Shard): Promise<void> {
    await this.pool.query(
      `INSERT INTO key_rotation_cursor (id, shard) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET shard = excluded.shard`,
      [shard],
    );
  }

  /**
   * Deletes what has expired, one shard after the other. Only for space, so call
   * it now and then: every method checks expiry.
   */
  async sweep(now: EpochMillis): Promise<void> {
    for (const shard of allShards) {
      await new PostgresShardAccess(this.pool, shard).write(async (client) => {
        for (const [table, column] of [
          ["pending_proofs", "expires_at"],
          ["registrations", "expires_at"],
          ["wakes", "key_expires_at"],
          ["used_proofs", "expires_at"],
        ]) {
          await client.query(
            `DELETE FROM ${table} WHERE shard = $1 AND ${column} <= $2`,
            [shard, now],
          );
        }
      });
    }
  }

  exportShardSnapshot(shard: Shard): Promise<ShardSnapshot> {
    // With the lock, so that all tables are read as of the same moment.
    return new PostgresShardAccess(this.pool, shard).write(async (client) => {
      const content: Record<string, unknown> = {};
      for (const [table, columns] of Object.entries(snapshotTables)) {
        const names = Object.keys(columns);
        // As JSON, in which a bigint is a number.
        const { rows } = await client.query<{ rows: unknown[] }>(
          `SELECT coalesce(json_agg(r), '[]') AS rows FROM (
             SELECT ${names.join()} FROM ${table} WHERE shard = $1
             ORDER BY 1, 2) AS r`,
          [shard],
        );
        content[table] = rows[0]?.rows;
      }
      const { key_rotation_state: rotation, ...tables } = content;
      return parseShardSnapshot(
        {
          schema_version: shardSnapshotVersion,
          shard,
          ...tables,
          revoked_devices: await revokedDevices(client, shard),
          key_rotation_state: (rotation as unknown[])[0] ?? null,
        },
        shard,
      );
    });
  }

  async importShardSnapshot(
    shard: Shard,
    value: unknown,
  ): Promise<ImportResult> {
    const parsed = parseShardSnapshot(value, shard);
    return new PostgresShardAccess(this.pool, shard).write(async (client) => {
      const { rows } = await client.query<{ used: boolean }>(
        `SELECT ${contentTables
          .map((table) => `EXISTS (SELECT 1 FROM ${table} WHERE shard = $1)`)
          .join(" OR ")} AS used`,
        [shard],
      );
      if (rows[0]?.used !== false) return { kind: "not_empty" };

      const snapshot = withoutRevoked(
        parsed,
        await revokedDevices(client, shard),
      );
      const { key_rotation_state: rotation } = snapshot;
      const content = {
        ...snapshot,
        key_rotation_state: rotation ? [rotation] : [],
      };
      await client.query("DELETE FROM key_rotation_state WHERE shard = $1", [
        shard,
      ]);
      for (const [table, columns] of Object.entries(snapshotTables)) {
        const names = Object.keys(columns).join();
        const types = Object.entries(columns).map((column) => column.join(" "));
        await client.query(
          `INSERT INTO ${table} (shard, ${names})
           SELECT $1, ${names} FROM json_to_recordset($2::json) AS r(${types})`,
          [shard, JSON.stringify(content[table as keyof typeof snapshotTables])],
        );
      }
      await client.query(
        `INSERT INTO revoked_devices (shard, device_id)
         SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
        [shard, snapshot.revoked_devices],
      );
      return {
        kind: "imported",
        devices: snapshot.devices.length,
        revokedDevices: parsed.devices.length - snapshot.devices.length,
      };
    });
  }
}

/**
 * What a snapshot has of each table, the key first. No key has more than two
 * columns, so ordering by the first two always gives the same order.
 */
const snapshotTables = {
  devices: {
    device_id: "text",
    credential_hash: "text",
    provider: "text",
    provider_generation: "bigint",
    sealed_token: "text",
    gone: "boolean",
  },
  pending_proofs: {
    handle_hash: "text",
    challenge_hash: "text",
    purpose: "text",
    provider: "text",
    device_id: "text",
    from_generation: "bigint",
    sealed_token: "text",
    expires_at: "bigint",
  },
  registrations: {
    registration_id: "text",
    generation: "bigint",
    device_id: "text",
    wake_token_hash: "text",
    sender_key_thumbprint: "text",
    expires_at: "bigint",
  },
  wakes: {
    registration_id: "text",
    key_hash: "text",
    attempt_id: "text",
    accepted: "boolean",
    lease_expires_at: "bigint",
    key_expires_at: "bigint",
  },
  used_proofs: { proof_hash: "text", expires_at: "bigint" },
  key_rotation_state: {
    target_kid: "text",
    status: "text",
    devices_remaining: "bigint",
    pending_remaining: "bigint",
    failed_rows: "bigint",
    unknown_kids: "text[]",
    updated_at: "bigint",
    completed_at: "bigint",
    position_table: "text",
    position_key: "text",
  },
} as const;

/** The tables that make a shard not empty. */
const contentTables = [
  "devices",
  "pending_proofs",
  "registrations",
  "wakes",
  "used_proofs",
];

async function revokedDevices(
  client: PoolClient,
  shard: Shard,
): Promise<string[]> {
  const { rows } = await client.query<{ device_id: string }>(
    "SELECT device_id FROM revoked_devices WHERE shard = $1 ORDER BY device_id",
    [shard],
  );
  return rows.map((row) => row.device_id);
}

class PostgresShard implements ShardStorePort {
  constructor(private readonly access: PostgresShardAccess) {}

  createPending(pending: PendingProof): Promise<boolean> {
    const enrollment = pending.purpose === "enrollment";
    return this.#change(
      `INSERT INTO pending_proofs (shard, handle_hash, challenge_hash, purpose,
         provider, device_id, from_generation, sealed_token, expires_at)
       SELECT $1, $2, $3, $4, $5, $6::text, $7, $8, $9
       WHERE $6::text IS NULL OR EXISTS
         (SELECT 1 FROM devices WHERE shard = $1 AND device_id = $6::text)`,
      pending.handleHash,
      pending.challengeHash,
      pending.purpose,
      enrollment ? pending.provider : null,
      enrollment ? null : pending.deviceId,
      enrollment ? null : pending.fromGeneration,
      pending.sealedToken,
      pending.expiresAt,
    );
  }

  completeEnrollment(input: CompleteEnrollment): Promise<CompletionResult> {
    const { shard } = this.access;
    return this.access.write(async (client) => {
      const pending = await first<{ provider: Provider; sealed_token: string }>(
        client,
        `DELETE FROM pending_proofs
         WHERE shard = $1 AND handle_hash = $2 AND challenge_hash = $3
           AND expires_at > $4 AND purpose = 'enrollment'
         RETURNING provider, sealed_token`,
        [shard, input.handleHash, input.challengeHash, input.now],
      );
      if (!pending) return refused;
      await client.query(
        `INSERT INTO devices (shard, device_id, credential_hash, provider,
           provider_generation, sealed_token)
         VALUES ($1, $2, $3, $4, 1, $5)`,
        [
          shard,
          input.deviceId,
          input.credentialHash,
          pending.provider,
          pending.sealed_token,
        ],
      );
      return {
        kind: "completed",
        device: {
          deviceId: input.deviceId,
          provider: pending.provider,
          providerGeneration: 1,
        },
      };
    });
  }

  completeRotation(input: CompleteRotation): Promise<RotationResult> {
    const { shard } = this.access;
    return this.access.write(async (client) => {
      const exists = await first(
        client,
        "SELECT 1 FROM devices WHERE shard = $1 AND device_id = $2",
        [shard, input.deviceId],
      );
      if (!exists) return { kind: "revoked" };
      const pending = await first<{ sealed_token: string }>(
        client,
        `DELETE FROM pending_proofs
         WHERE shard = $1 AND handle_hash = $2 AND challenge_hash = $3
           AND expires_at > $4 AND purpose = 'rotation' AND device_id = $5
           AND from_generation = (SELECT provider_generation FROM devices
             WHERE shard = $1 AND device_id = $5)
         RETURNING sealed_token`,
        [
          shard,
          input.handleHash,
          input.challengeHash,
          input.now,
          input.deviceId,
        ],
      );
      if (!pending) return refused;
      const device = await first<DeviceRow>(
        client,
        `UPDATE devices SET sealed_token = $3, gone = false,
           provider_generation = provider_generation + 1
         WHERE shard = $1 AND device_id = $2
         RETURNING device_id, provider, provider_generation`,
        [shard, input.deviceId, pending.sealed_token],
      );
      return device ? { kind: "completed", device: toDevice(device) } : refused;
    });
  }

  async findDevice(credentialHash: SecretHash): Promise<Device | null> {
    const { rows } = await this.access.pool.query<DeviceRow>(
      `SELECT device_id, provider, provider_generation FROM devices
       WHERE shard = $1 AND credential_hash = $2`,
      [this.access.shard, credentialHash],
    );
    return rows[0] ? toDevice(rows[0]) : null;
  }

  createRegistration(registration: Registration): Promise<boolean> {
    return this.#change(
      `INSERT INTO registrations (shard, registration_id, generation, device_id,
         wake_token_hash, sender_key_thumbprint, expires_at)
       SELECT $1, $2, $3, device_id, $4, $5, $6 FROM devices
       WHERE shard = $1 AND device_id = $7`,
      registration.registrationId,
      registration.generation,
      registration.wakeTokenHash,
      registration.senderKeyThumbprint,
      registration.expiresAt,
      registration.deviceId,
    );
  }

  async revokeRegistration(
    deviceId: string,
    registrationId: string,
  ): Promise<void> {
    const { shard } = this.access;
    await this.access.write(async (client) => {
      const { rowCount } = await client.query(
        `DELETE FROM registrations
         WHERE shard = $1 AND registration_id = $2 AND device_id = $3`,
        [shard, registrationId, deviceId],
      );
      if (!rowCount) return;
      await client.query(
        "DELETE FROM wakes WHERE shard = $1 AND registration_id = $2",
        [shard, registrationId],
      );
    });
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.access.write(async (client) => {
      for (const statement of [
        `INSERT INTO revoked_devices (shard, device_id)
         SELECT shard, device_id FROM devices WHERE shard = $1 AND device_id = $2
         ON CONFLICT DO NOTHING`,
        `DELETE FROM wakes WHERE shard = $1 AND registration_id IN
           (SELECT registration_id FROM registrations
            WHERE shard = $1 AND device_id = $2)`,
        "DELETE FROM registrations WHERE shard = $1 AND device_id = $2",
        "DELETE FROM pending_proofs WHERE shard = $1 AND device_id = $2",
        "DELETE FROM devices WHERE shard = $1 AND device_id = $2",
      ]) {
        await client.query(statement, [this.access.shard, deviceId]);
      }
    });
  }

  async findGrant(
    wakeTokenHash: SecretHash,
    now: EpochMillis,
  ): Promise<WakeGrant | null> {
    const { rows } = await this.access.pool.query<{
      registration_id: string;
      generation: string;
      sender_key_thumbprint: string;
      expires_at: string;
    }>(
      `SELECT registration_id, generation, sender_key_thumbprint, expires_at
       FROM registrations
       WHERE shard = $1 AND wake_token_hash = $2 AND expires_at > $3`,
      [this.access.shard, wakeTokenHash, now],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      registrationId: row.registration_id,
      generation: Number(row.generation),
      senderKeyThumbprint: row.sender_key_thumbprint,
      expiresAt: Number(row.expires_at),
    };
  }

  claimProof(input: ClaimProof): Promise<boolean> {
    return this.#change(
      `INSERT INTO used_proofs (shard, proof_hash, expires_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (shard, proof_hash) DO UPDATE
         SET expires_at = excluded.expires_at
         WHERE used_proofs.expires_at <= $4`,
      input.proofHash,
      input.expiresAt,
      input.now,
    );
  }

  beginWake(input: BeginWake): Promise<BeginWakeResult> {
    const { shard } = this.access;
    return this.access.write(async (client) => {
      const row = await first<
        DeviceRow & { sealed_token: SealedToken; gone: boolean }
      >(
        client,
        `SELECT device_id, provider, provider_generation, sealed_token, gone
         FROM registrations JOIN devices USING (shard, device_id)
         WHERE shard = $1 AND registration_id = $2 AND generation = $3
           AND expires_at > $4`,
        [shard, input.registrationId, input.generation, input.now],
      );
      if (!row) return { kind: "revoked" };
      if (row.gone) return { kind: "gone" };

      const { rowCount: claimed } = await client.query(
        `INSERT INTO wakes (shard, registration_id, key_hash, attempt_id,
           accepted, lease_expires_at, key_expires_at)
         VALUES ($1, $2, $3, $4, false, $5, $6)
         ON CONFLICT (shard, registration_id, key_hash) DO UPDATE SET
           attempt_id = excluded.attempt_id,
           accepted = false,
           lease_expires_at = excluded.lease_expires_at,
           key_expires_at = excluded.key_expires_at
         WHERE CASE WHEN wakes.accepted THEN wakes.key_expires_at
           ELSE wakes.lease_expires_at END <= $7`,
        [
          shard,
          input.registrationId,
          input.idempotencyKeyHash,
          input.attemptId,
          input.leaseExpiresAt,
          input.keyExpiresAt,
          input.now,
        ],
      );
      if (claimed) {
        return {
          kind: "started",
          destination: { ...toDevice(row), sealedToken: row.sealed_token },
        };
      }
      const earlier = await first<{ accepted: boolean }>(
        client,
        `SELECT accepted FROM wakes
         WHERE shard = $1 AND registration_id = $2 AND key_hash = $3`,
        [shard, input.registrationId, input.idempotencyKeyHash],
      );
      return { kind: earlier?.accepted ? "duplicate" : "in_flight" };
    });
  }

  async finishWake(input: FinishWake): Promise<void> {
    await this.#change(
      `${input.accepted ? "UPDATE wakes SET accepted = true" : "DELETE FROM wakes"}
       WHERE shard = $1 AND registration_id = $2 AND key_hash = $3
         AND attempt_id = $4`,
      input.registrationId,
      input.idempotencyKeyHash,
      input.attemptId,
    );
  }

  markProviderGone(
    deviceId: string,
    providerGeneration: number,
  ): Promise<boolean> {
    return this.#change(
      `UPDATE devices SET gone = true
       WHERE shard = $1 AND device_id = $2 AND provider_generation = $3`,
      deviceId,
      providerGeneration,
    );
  }

  /** Runs one statement, with the shard as $1. Says whether it changed a row. */
  #change(statement: string, ...values: unknown[]): Promise<boolean> {
    return this.access.write(async (client) => {
      const { rowCount } = await client.query(statement, [
        this.access.shard,
        ...values,
      ]);
      return rowCount === 1;
    });
  }
}

async function first<Row extends QueryResultRow>(
  client: PoolClient,
  query: string,
  values: unknown[],
): Promise<Row | undefined> {
  return (await client.query<Row>(query, values)).rows[0];
}

/** `pg` gives a bigint as text. */
interface DeviceRow {
  device_id: string;
  provider: Provider;
  provider_generation: string;
}

function toDevice(row: DeviceRow): Device {
  return {
    deviceId: row.device_id,
    provider: row.provider,
    providerGeneration: Number(row.provider_generation),
  };
}
