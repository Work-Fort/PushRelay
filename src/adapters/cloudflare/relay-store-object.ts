import { DurableObject } from "cloudflare:workers";
import {
  nextCheckpoint,
  parseShardSnapshot,
  sealedTokenPrefix,
  shardChanges,
  shardSnapshotVersion,
  withoutRevoked,
} from "../../core/index.js";
import type {
  BeginWake,
  BeginWakeResult,
  ClaimProof,
  CompleteEnrollment,
  CompleteRotation,
  CommitRewrap,
  CompletionResult,
  Device,
  EpochMillis,
  FinishWake,
  ImportResult,
  PendingProof,
  Provider,
  Registration,
  RewrapBatch,
  RewrapCandidate,
  RotationCheckpoint,
  RotationResult,
  RotationStatus,
  RowPosition,
  SealedTable,
  SealedToken,
  SecretHash,
  Shard,
  ShardChange,
  ShardInspection,
  ShardSnapshot,
  WakeGrant,
} from "../../core/index.js";
import { shardObjectName } from "./durable-object-store.js";

const schema = `
  CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    credential_hash TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    provider_generation INTEGER NOT NULL,
    sealed_token TEXT NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  -- Long enough for the version and key ID, so that the devices that a key
  -- didn't seal are found without reading the others.
  CREATE INDEX IF NOT EXISTS devices_key ON devices (substr(sealed_token, 1, 36));

  -- Only IDs, so that no import brings a revoked device back.
  CREATE TABLE IF NOT EXISTS revoked_devices (
    device_id TEXT PRIMARY KEY
  ) STRICT;

  -- provider is set for an enrollment, device_id and from_generation for a
  -- rotation.
  CREATE TABLE IF NOT EXISTS pending_proofs (
    handle_hash TEXT PRIMARY KEY,
    challenge_hash TEXT NOT NULL,
    purpose TEXT NOT NULL,
    provider TEXT,
    device_id TEXT,
    from_generation INTEGER,
    sealed_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS pending_proofs_device ON pending_proofs (device_id);
  CREATE INDEX IF NOT EXISTS pending_proofs_expiry ON pending_proofs (expires_at);

  CREATE TABLE IF NOT EXISTS registrations (
    registration_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL,
    device_id TEXT NOT NULL,
    wake_token_hash TEXT NOT NULL UNIQUE,
    sender_key_thumbprint TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS registrations_device ON registrations (device_id);
  CREATE INDEX IF NOT EXISTS registrations_expiry ON registrations (expires_at);

  CREATE TABLE IF NOT EXISTS wakes (
    registration_id TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    accepted INTEGER NOT NULL,
    lease_expires_at INTEGER NOT NULL,
    key_expires_at INTEGER NOT NULL,
    PRIMARY KEY (registration_id, key_hash)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS wakes_expiry ON wakes (key_expires_at);

  CREATE TABLE IF NOT EXISTS used_proofs (
    proof_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS used_proofs_expiry ON used_proofs (expires_at);

  -- One row: the checkpoint, and after which row the current pass goes on.
  CREATE TABLE IF NOT EXISTS key_rotation_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    target_kid TEXT NOT NULL,
    status TEXT NOT NULL,
    devices_remaining INTEGER NOT NULL,
    pending_remaining INTEGER NOT NULL,
    failed_rows INTEGER NOT NULL,
    unknown_kids TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    position_table TEXT,
    position_key TEXT
  ) STRICT;
`;

const sweepIntervalMillis = 60 * 60 * 1000;

const refused: CompletionResult = { kind: "refused" };

/**
 * One shard of the relay's state, in the SQLite storage of a Durable Object. An
 * object runs in one place and these methods never await, so nothing can
 * interleave with one; `transactionSync` makes the ones with several writes
 * all-or-nothing.
 */
export class RelayStoreObject extends DurableObject {
  readonly #sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      this.#sql.exec(schema);
      if ((await ctx.storage.getAlarm()) === null) {
        await ctx.storage.setAlarm(Date.now() + sweepIntervalMillis);
      }
    });
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    this.sweep(now);
    await this.ctx.storage.setAlarm(now + sweepIntervalMillis);
  }

  /** Deletes what has expired. Only for space: every method checks expiry. */
  sweep(now: EpochMillis): void {
    this.ctx.storage.transactionSync(() => {
      this.#sql.exec("DELETE FROM pending_proofs WHERE expires_at <= ?", now);
      this.#sql.exec("DELETE FROM registrations WHERE expires_at <= ?", now);
      this.#sql.exec("DELETE FROM wakes WHERE key_expires_at <= ?", now);
      this.#sql.exec("DELETE FROM used_proofs WHERE expires_at <= ?", now);
    });
  }

  /**
   * Makes one change, unless `permittedUntil` has come. Nothing awaits between the
   * check and the change, so the permission can't end in between.
   */
  change(
    name: ShardChange,
    input: readonly unknown[],
    permittedUntil: EpochMillis | null,
  ): { permitted: false } | { permitted: true; result: unknown } {
    if (!shardChanges.includes(name)) throw new TypeError("not a change");
    if (permittedUntil !== null && Date.now() >= permittedUntil) {
      return { permitted: false };
    }
    const change = this[name] as (...input: unknown[]) => unknown;
    return { permitted: true, result: change.apply(this, [...input]) };
  }

  createPending(pending: PendingProof): boolean {
    const enrollment = pending.purpose === "enrollment";
    const created = this.#first(
      `INSERT INTO pending_proofs (handle_hash, challenge_hash, purpose,
         provider, device_id, from_generation, sealed_token, expires_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
       WHERE ?5 IS NULL OR EXISTS (SELECT 1 FROM devices WHERE device_id = ?5)
       RETURNING handle_hash`,
      pending.handleHash,
      pending.challengeHash,
      pending.purpose,
      enrollment ? pending.provider : null,
      enrollment ? null : pending.deviceId,
      enrollment ? null : pending.fromGeneration,
      pending.sealedToken,
      pending.expiresAt,
    );
    return created !== undefined;
  }

  completeEnrollment(input: CompleteEnrollment): CompletionResult {
    return this.ctx.storage.transactionSync(() => {
      const pending = this.#first<{ provider: Provider; sealed_token: string }>(
        `DELETE FROM pending_proofs
         WHERE handle_hash = ? AND challenge_hash = ? AND expires_at > ?
           AND purpose = 'enrollment'
         RETURNING provider, sealed_token`,
        input.handleHash,
        input.challengeHash,
        input.now,
      );
      if (!pending) return refused;
      this.#sql.exec(
        `INSERT INTO devices (device_id, credential_hash, provider,
           provider_generation, sealed_token)
         VALUES (?, ?, ?, 1, ?)`,
        input.deviceId,
        input.credentialHash,
        pending.provider,
        pending.sealed_token,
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

  completeRotation(input: CompleteRotation): RotationResult {
    return this.ctx.storage.transactionSync(() => {
      const exists = this.#first(
        "SELECT device_id FROM devices WHERE device_id = ?",
        input.deviceId,
      );
      if (!exists) return { kind: "revoked" };
      const pending = this.#first<{ sealed_token: string }>(
        `DELETE FROM pending_proofs
         WHERE handle_hash = ? AND challenge_hash = ? AND expires_at > ?
           AND purpose = 'rotation' AND device_id = ?
           AND from_generation = (SELECT provider_generation FROM devices
             WHERE devices.device_id = pending_proofs.device_id)
         RETURNING sealed_token`,
        input.handleHash,
        input.challengeHash,
        input.now,
        input.deviceId,
      );
      if (!pending) return refused;
      const device = this.#first<DeviceRow>(
        `UPDATE devices SET sealed_token = ?, gone = 0,
           provider_generation = provider_generation + 1
         WHERE device_id = ?
         RETURNING device_id, provider, provider_generation`,
        pending.sealed_token,
        input.deviceId,
      );
      return device ? { kind: "completed", device: toDevice(device) } : refused;
    });
  }

  findDevice(credentialHash: SecretHash): Device | null {
    const row = this.#first<DeviceRow>(
      `SELECT device_id, provider, provider_generation FROM devices
       WHERE credential_hash = ?`,
      credentialHash,
    );
    return row ? toDevice(row) : null;
  }

  createRegistration(registration: Registration): boolean {
    const created = this.#first(
      `INSERT INTO registrations (registration_id, generation, device_id,
         wake_token_hash, sender_key_thumbprint, expires_at)
       SELECT ?, ?, device_id, ?, ?, ? FROM devices WHERE device_id = ?
       RETURNING registration_id`,
      registration.registrationId,
      registration.generation,
      registration.wakeTokenHash,
      registration.senderKeyThumbprint,
      registration.expiresAt,
      registration.deviceId,
    );
    return created !== undefined;
  }

  revokeRegistration(deviceId: string, registrationId: string): void {
    this.ctx.storage.transactionSync(() => {
      const revoked = this.#first(
        `DELETE FROM registrations WHERE registration_id = ? AND device_id = ?
         RETURNING registration_id`,
        registrationId,
        deviceId,
      );
      if (!revoked) return;
      this.#sql.exec(
        "DELETE FROM wakes WHERE registration_id = ?",
        registrationId,
      );
    });
  }

  revokeDevice(deviceId: string): void {
    this.ctx.storage.transactionSync(() => {
      this.#sql.exec(
        `INSERT OR IGNORE INTO revoked_devices
         SELECT device_id FROM devices WHERE device_id = ?`,
        deviceId,
      );
      this.#sql.exec(
        `DELETE FROM wakes WHERE registration_id IN
           (SELECT registration_id FROM registrations WHERE device_id = ?)`,
        deviceId,
      );
      this.#sql.exec("DELETE FROM registrations WHERE device_id = ?", deviceId);
      this.#sql.exec("DELETE FROM pending_proofs WHERE device_id = ?", deviceId);
      this.#sql.exec("DELETE FROM devices WHERE device_id = ?", deviceId);
    });
  }

  findGrant(wakeTokenHash: SecretHash, now: EpochMillis): WakeGrant | null {
    const row = this.#first<{
      registration_id: string;
      generation: number;
      sender_key_thumbprint: string;
      expires_at: number;
    }>(
      `SELECT registration_id, generation, sender_key_thumbprint, expires_at
       FROM registrations WHERE wake_token_hash = ? AND expires_at > ?`,
      wakeTokenHash,
      now,
    );
    if (!row) return null;
    return {
      registrationId: row.registration_id,
      generation: row.generation,
      senderKeyThumbprint: row.sender_key_thumbprint,
      expiresAt: row.expires_at,
    };
  }

  claimProof(input: ClaimProof): boolean {
    const claimed = this.#first(
      `INSERT INTO used_proofs (proof_hash, expires_at) VALUES (?, ?)
       ON CONFLICT (proof_hash) DO UPDATE SET expires_at = excluded.expires_at
         WHERE used_proofs.expires_at <= ?
       RETURNING proof_hash`,
      input.proofHash,
      input.expiresAt,
      input.now,
    );
    return claimed !== undefined;
  }

  beginWake(input: BeginWake): BeginWakeResult {
    return this.ctx.storage.transactionSync(() => {
      const row = this.#first<
        DeviceRow & { sealed_token: string; gone: number }
      >(
        `SELECT device_id, provider, provider_generation, sealed_token, gone
         FROM registrations JOIN devices USING (device_id)
         WHERE registration_id = ? AND generation = ? AND expires_at > ?`,
        input.registrationId,
        input.generation,
        input.now,
      );
      if (!row) return { kind: "revoked" };
      if (row.gone) return { kind: "gone" };

      const claimed = this.#first(
        `INSERT INTO wakes (registration_id, key_hash, attempt_id, accepted,
           lease_expires_at, key_expires_at)
         VALUES (?1, ?2, ?3, 0, ?4, ?5)
         ON CONFLICT (registration_id, key_hash) DO UPDATE SET
           attempt_id = excluded.attempt_id,
           accepted = 0,
           lease_expires_at = excluded.lease_expires_at,
           key_expires_at = excluded.key_expires_at
         WHERE CASE WHEN wakes.accepted THEN wakes.key_expires_at
           ELSE wakes.lease_expires_at END <= ?6
         RETURNING attempt_id`,
        input.registrationId,
        input.idempotencyKeyHash,
        input.attemptId,
        input.leaseExpiresAt,
        input.keyExpiresAt,
        input.now,
      );
      if (claimed) {
        return {
          kind: "started",
          destination: {
            ...toDevice(row),
            sealedToken: row.sealed_token as SealedToken,
          },
        };
      }
      const earlier = this.#first<{ accepted: number }>(
        "SELECT accepted FROM wakes WHERE registration_id = ? AND key_hash = ?",
        input.registrationId,
        input.idempotencyKeyHash,
      );
      return { kind: earlier?.accepted ? "duplicate" : "in_flight" };
    });
  }

  finishWake(input: FinishWake): void {
    this.#sql.exec(
      input.accepted
        ? `UPDATE wakes SET accepted = 1
           WHERE registration_id = ? AND key_hash = ? AND attempt_id = ?`
        : `DELETE FROM wakes
           WHERE registration_id = ? AND key_hash = ? AND attempt_id = ?`,
      input.registrationId,
      input.idempotencyKeyHash,
      input.attemptId,
    );
  }

  markProviderGone(deviceId: string, providerGeneration: number): boolean {
    const marked = this.#first(
      `UPDATE devices SET gone = 1
       WHERE device_id = ? AND provider_generation = ?
       RETURNING device_id`,
      deviceId,
      providerGeneration,
    );
    return marked !== undefined;
  }

  /**
   * The rewrap's encryption is asynchronous, so it can't be in here: the caller
   * does it between `readRewrapBatch` and `commitRewrap`.
   */
  readRewrapBatch(
    targetKeyId: string,
    limit: number,
    now: EpochMillis,
  ): RewrapBatch {
    return this.ctx.storage.transactionSync(() => {
      this.#sql.exec("DELETE FROM pending_proofs WHERE expires_at <= ?", now);
      const stored = this.#rotation();
      const previous =
        stored?.checkpoint.targetKeyId === targetKeyId ? stored : null;
      let from = previous?.position ?? null;
      this.#saveRotation(
        {
          targetKeyId,
          failedRows: previous?.checkpoint.failedRows ?? 0,
          unknownKeyIds: previous?.checkpoint.unknownKeyIds ?? [],
          updatedAt: now,
        },
        from,
      );

      // One more than asked for, to know whether the pass ends here.
      let rows = this.#candidates(targetKeyId, from, limit + 1);
      if (rows.length === 0 && from) {
        from = null;
        rows = this.#candidates(targetKeyId, from, limit + 1);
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

  commitRewrap(input: CommitRewrap): number {
    return this.ctx.storage.transactionSync(() => {
      const previous = this.#rotation()?.checkpoint;
      if (previous?.targetKeyId !== input.targetKeyId) return 0;
      let count = 0;
      for (const { table, key, sealedToken, rewrapped } of input.rewrapped) {
        const swapped = this.#first(
          table === "devices"
            ? `UPDATE devices SET sealed_token = ?
               WHERE device_id = ? AND sealed_token = ? RETURNING device_id`
            : `UPDATE pending_proofs SET sealed_token = ?
               WHERE handle_hash = ? AND sealed_token = ? RETURNING handle_hash`,
          rewrapped,
          key,
          sealedToken,
        );
        if (swapped) count += 1;
      }
      const failed = input.failed.filter(({ table, key, sealedToken }) =>
        this.#first(
          table === "devices"
            ? "SELECT 1 FROM devices WHERE device_id = ? AND sealed_token = ?"
            : `SELECT 1 FROM pending_proofs
               WHERE handle_hash = ? AND sealed_token = ?`,
          key,
          sealedToken,
        ),
      );
      const earlier = input.from === null ? null : previous;
      this.#saveRotation(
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

  inspectRotation(targetKeyId: string): ShardInspection {
    return {
      checkpoint: this.#rotation()?.checkpoint ?? null,
      ...this.#remaining(targetKeyId),
    };
  }

  /**
   * See SnapshotPort. Only for code that has a binding to this class: the Worker
   * has no route for it.
   */
  exportShardSnapshot(shard: Shard): ShardSnapshot {
    this.#checkShard(shard);
    return this.ctx.storage.transactionSync(() => {
      const [rotation = null] = this.#rows(
        "key_rotation_state",
        snapshotColumns.key_rotation_state,
      );
      return parseShardSnapshot(
        {
          schema_version: shardSnapshotVersion,
          shard,
          devices: this.#rows("devices", snapshotColumns.devices).map(
            (row) => ({ ...row, gone: row["gone"] === 1 }),
          ),
          revoked_devices: this.#revokedDevices(),
          pending_proofs: this.#rows(
            "pending_proofs",
            snapshotColumns.pending_proofs,
          ),
          registrations: this.#rows(
            "registrations",
            snapshotColumns.registrations,
          ),
          wakes: this.#rows("wakes", snapshotColumns.wakes).map((row) => ({
            ...row,
            accepted: row["accepted"] === 1,
          })),
          used_proofs: this.#rows("used_proofs", snapshotColumns.used_proofs),
          key_rotation_state: rotation && {
            ...rotation,
            unknown_kids: JSON.parse(String(rotation["unknown_kids"])),
          },
        },
        shard,
      );
    });
  }

  /** See SnapshotPort, and `exportShardSnapshot`. */
  importShardSnapshot(shard: Shard, value: unknown): ImportResult {
    this.#checkShard(shard);
    const parsed = parseShardSnapshot(value, shard);
    return this.ctx.storage.transactionSync(() => {
      const isEmpty = contentTables.every(
        (table) => !this.#first(`SELECT 1 FROM ${table} LIMIT 1`),
      );
      if (!isEmpty) return { kind: "not_empty" };

      const snapshot = withoutRevoked(parsed, this.#revokedDevices());
      for (const table of contentTables) {
        this.#insert(table, snapshotColumns[table], snapshot[table]);
      }
      for (const deviceId of snapshot.revoked_devices) {
        this.#sql.exec(
          "INSERT OR IGNORE INTO revoked_devices VALUES (?)",
          deviceId,
        );
      }
      this.#sql.exec("DELETE FROM key_rotation_state");
      const { key_rotation_state: rotation } = snapshot;
      if (rotation) {
        this.#insert(
          "key_rotation_state",
          ["id", ...snapshotColumns.key_rotation_state],
          [{ id: 1, ...rotation }],
        );
      }
      return {
        kind: "imported",
        devices: snapshot.devices.length,
        revokedDevices: parsed.devices.length - snapshot.devices.length,
      };
    });
  }

  /** An object only knows its shard by its name. */
  #checkShard(shard: Shard): void {
    if (this.ctx.id.name !== shardObjectName(shard)) {
      throw new Error("called for another shard");
    }
  }

  #revokedDevices(): string[] {
    return this.#rows("revoked_devices", ["device_id"]).map((row) =>
      String(row["device_id"]),
    );
  }

  /** Whole tables, in an order that is always the same: see `snapshotColumns`. */
  #rows(table: string, columns: readonly string[]) {
    return this.#sql
      .exec(
        `SELECT ${columns.join()} FROM ${table}
         ORDER BY ${columns.slice(0, 2).join()}`,
      )
      .toArray();
  }

  #insert(
    table: string,
    columns: readonly string[],
    rows: readonly object[],
  ): void {
    for (const row of rows) {
      const values = new Map<string, unknown>(Object.entries(row));
      this.#sql.exec(
        `INSERT INTO ${table} (${columns.join()})
         VALUES (${columns.map(() => "?").join()})`,
        ...columns.map((column) => toSqlValue(values.get(column))),
      );
    }
  }

  #rotation(): {
    readonly checkpoint: RotationCheckpoint;
    readonly position: RowPosition | null;
  } | null {
    const row = this.#first<{
      target_kid: string;
      status: RotationStatus;
      devices_remaining: number;
      pending_remaining: number;
      failed_rows: number;
      unknown_kids: string;
      updated_at: number;
      completed_at: number | null;
      position_table: SealedTable | null;
      position_key: string | null;
    }>("SELECT * FROM key_rotation_state");
    if (!row) return null;
    const { position_table: table, position_key: key } = row;
    return {
      checkpoint: {
        targetKeyId: row.target_kid,
        status: row.status,
        devicesRemaining: row.devices_remaining,
        pendingRemaining: row.pending_remaining,
        failedRows: row.failed_rows,
        unknownKeyIds: JSON.parse(row.unknown_kids) as string[],
        updatedAt: row.updated_at,
        completedAt: row.completed_at,
      },
      position: table !== null && key !== null ? { table, key } : null,
    };
  }

  /** Counts the rows anew, so call it last in the transaction. */
  #saveRotation(
    current: Pick<
      RotationCheckpoint,
      "targetKeyId" | "failedRows" | "unknownKeyIds" | "updatedAt"
    >,
    position: RowPosition | null,
  ): void {
    const next = nextCheckpoint(this.#rotation()?.checkpoint ?? null, {
      ...current,
      ...this.#remaining(current.targetKeyId),
    });
    this.#sql.exec(
      `INSERT OR REPLACE INTO key_rotation_state (id, target_kid, status,
         devices_remaining, pending_remaining, failed_rows, unknown_kids,
         updated_at, completed_at, position_table, position_key)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      next.targetKeyId,
      next.status,
      next.devicesRemaining,
      next.pendingRemaining,
      next.failedRows,
      JSON.stringify(next.unknownKeyIds),
      next.updatedAt,
      next.completedAt,
      position?.table ?? null,
      position?.key ?? null,
    );
  }

  #remaining(targetKeyId: string) {
    const range = keyRange(targetKeyId);
    const count = (table: SealedTable) =>
      this.#first<{ n: number }>(
        `SELECT count(*) AS n FROM ${table} WHERE ${notInRange}`,
        ...range,
      )?.n ?? 0;
    return {
      devicesRemaining: count("devices"),
      pendingRemaining: count("pending_proofs"),
    };
  }

  /** Rows that the key didn't seal: pending proofs first, each table by key. */
  #candidates(
    targetKeyId: string,
    from: RowPosition | null,
    limit: number,
  ): RewrapCandidate[] {
    const range = keyRange(targetKeyId);
    const pending =
      from?.table === "devices"
        ? []
        : this.#sql
            .exec<CandidateRow>(
              `SELECT 'pending_proofs' AS "table", handle_hash AS key,
                 coalesce(provider, (SELECT provider FROM devices
                   WHERE devices.device_id = pending_proofs.device_id))
                   AS provider,
                 sealed_token
               FROM pending_proofs
               WHERE (${notInRange}) AND handle_hash > ?3
               ORDER BY handle_hash LIMIT ?4`,
              ...range,
              from?.key ?? "",
              limit,
            )
            .toArray();
    const devices = this.#sql
      .exec<CandidateRow>(
        `SELECT 'devices' AS "table", device_id AS key, provider, sealed_token
         FROM devices WHERE (${notInRange}) AND device_id > ?3
         ORDER BY device_id LIMIT ?4`,
        ...range,
        from?.table === "devices" ? from.key : "",
        limit - pending.length,
      )
      .toArray();
    return [...pending, ...devices].map(({ sealed_token, ...row }) => ({
      ...row,
      sealedToken: sealed_token as SealedToken,
    }));
  }

  #first<Row extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): Row | undefined {
    return this.#sql.exec<Row>(query, ...bindings).toArray()[0];
  }
}

/**
 * What a snapshot has of each table, the key first. No key has more than two
 * columns, so ordering by the first two always gives the same order.
 */
const snapshotColumns = {
  devices: [
    "device_id",
    "credential_hash",
    "provider",
    "provider_generation",
    "sealed_token",
    "gone",
  ],
  pending_proofs: [
    "handle_hash",
    "challenge_hash",
    "purpose",
    "provider",
    "device_id",
    "from_generation",
    "sealed_token",
    "expires_at",
  ],
  registrations: [
    "registration_id",
    "generation",
    "device_id",
    "wake_token_hash",
    "sender_key_thumbprint",
    "expires_at",
  ],
  wakes: [
    "registration_id",
    "key_hash",
    "attempt_id",
    "accepted",
    "lease_expires_at",
    "key_expires_at",
  ],
  used_proofs: ["proof_hash", "expires_at"],
  key_rotation_state: [
    "target_kid",
    "status",
    "devices_remaining",
    "pending_remaining",
    "failed_rows",
    "unknown_kids",
    "updated_at",
    "completed_at",
    "position_table",
    "position_key",
  ],
} as const;

/** The tables that make a shard not empty. */
const contentTables = [
  "devices",
  "pending_proofs",
  "registrations",
  "wakes",
  "used_proofs",
] as const;

/** SQLite has neither booleans nor arrays. */
function toSqlValue(value: unknown): SqlStorageValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (Array.isArray(value)) return JSON.stringify(value);
  return value as SqlStorageValue;
}

type CandidateRow = {
  table: SealedTable;
  key: string;
  provider: Provider | null;
  sealed_token: string;
};

/** Not LIKE, which ignores case and takes the "_" of a key ID for any character. */
const notInRange =
  "substr(sealed_token, 1, 36) < ?1 OR substr(sealed_token, 1, 36) >= ?2";

/** From the key's prefix to the first text after all that start with it. */
function keyRange(targetKeyId: string): [string, string] {
  const prefix = sealedTokenPrefix(targetKeyId);
  // "/" comes right after the "." at the end.
  return [prefix, `${prefix.slice(0, -1)}/`];
}

type DeviceRow = {
  device_id: string;
  provider: Provider;
  provider_generation: number;
};

function toDevice(row: DeviceRow): Device {
  return {
    deviceId: row.device_id,
    provider: row.provider,
    providerGeneration: row.provider_generation,
  };
}
