import { DurableObject } from "cloudflare:workers";
import type {
  BeginWake,
  BeginWakeResult,
  ClaimProof,
  CompleteEnrollment,
  CompleteRotation,
  CompletionResult,
  Device,
  EpochMillis,
  FinishWake,
  PendingProof,
  Provider,
  Registration,
  RotationResult,
  SealedToken,
  SecretHash,
  WakeGrant,
} from "../../core/index.js";

const schema = `
  CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    credential_hash TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    provider_generation INTEGER NOT NULL,
    sealed_token TEXT NOT NULL,
    gone INTEGER NOT NULL DEFAULT 0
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

  #first<Row extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: SqlStorageValue[]
  ): Row | undefined {
    return this.#sql.exec<Row>(query, ...bindings).toArray()[0];
  }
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
