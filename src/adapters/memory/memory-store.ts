import {
  nextCheckpoint,
  PermissionExpiredError,
  sealedTokenPrefix,
  shardChanges,
} from "../../core/index.js";
import type {
  BeginWake,
  BeginWakeResult,
  ClaimProof,
  ClockPort,
  CompleteEnrollment,
  CompleteRotation,
  CommitRewrap,
  CompletionResult,
  Device,
  EpochMillis,
  FinishWake,
  KeyRotationStorePort,
  PendingProof,
  Permission,
  Registration,
  RewrapBatch,
  RewrapCandidate,
  RotationCheckpoint,
  RotationResult,
  RowPosition,
  SealedToken,
  SecretHash,
  Shard,
  ShardInspection,
  ShardKeyRotationPort,
  ShardStorePort,
  StorePort,
  WakeGrant,
} from "../../core/index.js";
import { systemClock } from "../system-clock.js";

interface DeviceRow {
  readonly device: Device;
  readonly credentialHash: SecretHash;
  readonly sealedToken: SealedToken;
  readonly gone: boolean;
}

interface WakeRow {
  readonly attemptId: string;
  readonly accepted: boolean;
  readonly leaseExpiresAt: EpochMillis;
  readonly keyExpiresAt: EpochMillis;
}

const refused: CompletionResult = { kind: "refused" };

/** For tests and local use. */
export class MemoryStore implements StorePort, KeyRotationStorePort {
  readonly #shards = new Map<Shard, MemoryShard>();
  #cursor: Shard | null = null;

  constructor(private readonly clock: ClockPort = systemClock) {}

  forShard(shard: Shard, permission?: Permission): ShardStorePort {
    const store = this.#shard(shard);
    return permission ? whilePermitted(store, permission, this.clock) : store;
  }

  rotationOf(shard: Shard): ShardKeyRotationPort {
    return this.#shard(shard);
  }

  async loadCursor(): Promise<Shard | null> {
    return this.#cursor;
  }

  async saveCursor(shard: Shard): Promise<void> {
    this.#cursor = shard;
  }

  #shard(shard: Shard): MemoryShard {
    const store = this.#shards.get(shard) ?? new MemoryShard();
    this.#shards.set(shard, store);
    return store;
  }
}

/** Checks and changes in one step, because no change awaits anything. */
function whilePermitted(
  store: ShardStorePort,
  { expiresAt }: Permission,
  clock: ClockPort,
): ShardStorePort {
  const changes = new Set<PropertyKey>(shardChanges);
  return new Proxy(store, {
    get: (target, name) => {
      const method = Reflect.get(target, name) as (
        ...input: unknown[]
      ) => Promise<unknown>;
      return async (...input: unknown[]) => {
        if (changes.has(name) && clock.now() >= expiresAt) {
          throw new PermissionExpiredError();
        }
        return method.apply(target, input);
      };
    },
  });
}

/**
 * No method awaits anything, so each runs as one step and is atomic. Expired
 * entries are ignored, but only a rewrap deletes any.
 */
class MemoryShard implements ShardStorePort, ShardKeyRotationPort {
  readonly #pending = new Map<SecretHash, PendingProof>();
  readonly #devices = new Map<string, DeviceRow>();
  readonly #registrations = new Map<string, Registration>();
  /** By registration ID, then by idempotency key. */
  readonly #wakes = new Map<string, Map<SecretHash, WakeRow>>();
  readonly #proofs = new Map<SecretHash, EpochMillis>();
  #checkpoint: RotationCheckpoint | null = null;
  /** Where the current pass of the rewrap is. */
  #position: RowPosition | null = null;

  async createPending(pending: PendingProof): Promise<boolean> {
    if (pending.purpose === "rotation" && !this.#devices.has(pending.deviceId)) {
      return false;
    }
    this.#pending.set(pending.handleHash, pending);
    return true;
  }

  async completeEnrollment(
    input: CompleteEnrollment,
  ): Promise<CompletionResult> {
    const pending = this.#pending.get(input.handleHash);
    if (
      pending?.purpose !== "enrollment" ||
      pending.challengeHash !== input.challengeHash ||
      input.now >= pending.expiresAt
    ) {
      return refused;
    }
    this.#pending.delete(input.handleHash);
    const device: Device = {
      deviceId: input.deviceId,
      provider: pending.provider,
      providerGeneration: 1,
    };
    this.#devices.set(input.deviceId, {
      device,
      credentialHash: input.credentialHash,
      sealedToken: pending.sealedToken,
      gone: false,
    });
    return { kind: "completed", device };
  }

  async completeRotation(input: CompleteRotation): Promise<RotationResult> {
    const pending = this.#pending.get(input.handleHash);
    const row = this.#devices.get(input.deviceId);
    if (!row) return { kind: "revoked" };
    if (
      pending?.purpose !== "rotation" ||
      pending.deviceId !== input.deviceId ||
      pending.fromGeneration !== row.device.providerGeneration ||
      pending.challengeHash !== input.challengeHash ||
      input.now >= pending.expiresAt
    ) {
      return refused;
    }
    this.#pending.delete(input.handleHash);
    const device: Device = {
      ...row.device,
      providerGeneration: row.device.providerGeneration + 1,
    };
    this.#devices.set(input.deviceId, {
      ...row,
      device,
      sealedToken: pending.sealedToken,
      gone: false,
    });
    return { kind: "completed", device };
  }

  async findDevice(credentialHash: SecretHash): Promise<Device | null> {
    for (const row of this.#devices.values()) {
      if (row.credentialHash === credentialHash) return row.device;
    }
    return null;
  }

  async createRegistration(registration: Registration): Promise<boolean> {
    if (!this.#devices.has(registration.deviceId)) return false;
    this.#registrations.set(registration.registrationId, registration);
    return true;
  }

  async revokeRegistration(
    deviceId: string,
    registrationId: string,
  ): Promise<void> {
    if (this.#registrations.get(registrationId)?.deviceId !== deviceId) return;
    this.#registrations.delete(registrationId);
    this.#wakes.delete(registrationId);
  }

  async revokeDevice(deviceId: string): Promise<void> {
    this.#devices.delete(deviceId);
    for (const { registrationId, deviceId: owner } of [
      ...this.#registrations.values(),
    ]) {
      if (owner !== deviceId) continue;
      this.#registrations.delete(registrationId);
      this.#wakes.delete(registrationId);
    }
    for (const pending of [...this.#pending.values()]) {
      if (pending.purpose === "rotation" && pending.deviceId === deviceId) {
        this.#pending.delete(pending.handleHash);
      }
    }
  }

  async findGrant(
    wakeTokenHash: SecretHash,
    now: EpochMillis,
  ): Promise<WakeGrant | null> {
    for (const registration of this.#registrations.values()) {
      if (registration.wakeTokenHash !== wakeTokenHash) continue;
      if (now >= registration.expiresAt) return null;
      const { registrationId, generation, senderKeyThumbprint, expiresAt } =
        registration;
      return { registrationId, generation, senderKeyThumbprint, expiresAt };
    }
    return null;
  }

  async claimProof(input: ClaimProof): Promise<boolean> {
    const expiresAt = this.#proofs.get(input.proofHash);
    if (expiresAt !== undefined && input.now < expiresAt) return false;
    this.#proofs.set(input.proofHash, input.expiresAt);
    return true;
  }

  async beginWake(input: BeginWake): Promise<BeginWakeResult> {
    const registration = this.#registrations.get(input.registrationId);
    const row = registration && this.#devices.get(registration.deviceId);
    if (
      !row ||
      registration.generation !== input.generation ||
      input.now >= registration.expiresAt
    ) {
      return { kind: "revoked" };
    }
    if (row.gone) return { kind: "gone" };

    const wakes =
      this.#wakes.get(input.registrationId) ?? new Map<SecretHash, WakeRow>();
    this.#wakes.set(input.registrationId, wakes);
    const wake = wakes.get(input.idempotencyKeyHash);
    if (wake?.accepted && input.now < wake.keyExpiresAt) {
      return { kind: "duplicate" };
    }
    if (wake && !wake.accepted && input.now < wake.leaseExpiresAt) {
      return { kind: "in_flight" };
    }
    wakes.set(input.idempotencyKeyHash, {
      attemptId: input.attemptId,
      accepted: false,
      leaseExpiresAt: input.leaseExpiresAt,
      keyExpiresAt: input.keyExpiresAt,
    });
    return {
      kind: "started",
      destination: { ...row.device, sealedToken: row.sealedToken },
    };
  }

  async finishWake(input: FinishWake): Promise<void> {
    const wakes = this.#wakes.get(input.registrationId);
    const wake = wakes?.get(input.idempotencyKeyHash);
    if (!wakes || wake?.attemptId !== input.attemptId) return;
    if (input.accepted) {
      wakes.set(input.idempotencyKeyHash, { ...wake, accepted: true });
    } else {
      wakes.delete(input.idempotencyKeyHash);
    }
  }

  async markProviderGone(
    deviceId: string,
    providerGeneration: number,
  ): Promise<boolean> {
    const row = this.#devices.get(deviceId);
    if (row?.device.providerGeneration !== providerGeneration) return false;
    this.#devices.set(deviceId, { ...row, gone: true });
    return true;
  }

  async readBatch(
    targetKeyId: string,
    limit: number,
    now: EpochMillis,
  ): Promise<RewrapBatch> {
    for (const { handleHash, expiresAt } of [...this.#pending.values()]) {
      if (now >= expiresAt) this.#pending.delete(handleHash);
    }
    const previous =
      this.#checkpoint?.targetKeyId === targetKeyId ? this.#checkpoint : null;
    if (!previous) this.#position = null;
    this.#saveCheckpoint(
      targetKeyId,
      previous?.failedRows ?? 0,
      previous?.unknownKeyIds ?? [],
      now,
    );

    const candidates = this.#candidates(targetKeyId);
    let from = this.#position;
    let rows = candidates.filter((row) => isAfter(row, from));
    if (rows.length === 0) {
      from = null;
      rows = candidates;
    }
    const batch = rows.slice(0, limit);
    const last = batch.at(-1);
    const next =
      last && rows.length > limit ? { table: last.table, key: last.key } : null;
    return { rows: batch, from, next };
  }

  async commit(input: CommitRewrap): Promise<number> {
    const previous = this.#checkpoint;
    if (previous?.targetKeyId !== input.targetKeyId) return 0;
    let count = 0;
    for (const row of input.rewrapped) {
      if (this.#sealedToken(row) !== row.sealedToken) continue;
      const { key, rewrapped: sealedToken } = row;
      const pending = this.#pending.get(key as SecretHash);
      const device = this.#devices.get(key);
      if (row.table === "pending_proofs" && pending) {
        this.#pending.set(pending.handleHash, { ...pending, sealedToken });
      } else if (row.table === "devices" && device) {
        this.#devices.set(key, { ...device, sealedToken });
      }
      count += 1;
    }
    const failed = input.failed.filter(
      (row) => this.#sealedToken(row) === row.sealedToken,
    );
    const earlier = input.from === null ? null : previous;
    this.#position = input.next;
    this.#saveCheckpoint(
      input.targetKeyId,
      (earlier?.failedRows ?? 0) + failed.length,
      [
        ...(earlier?.unknownKeyIds ?? []),
        ...failed.flatMap(({ unknownKeyId }) => unknownKeyId ?? []),
      ],
      input.now,
    );
    return count;
  }

  async inspect(targetKeyId: string): Promise<ShardInspection> {
    return { checkpoint: this.#checkpoint, ...this.#remaining(targetKeyId) };
  }

  #saveCheckpoint(
    targetKeyId: string,
    failedRows: number,
    unknownKeyIds: readonly string[],
    updatedAt: EpochMillis,
  ): void {
    this.#checkpoint = nextCheckpoint(this.#checkpoint, {
      targetKeyId,
      ...this.#remaining(targetKeyId),
      failedRows,
      unknownKeyIds,
      updatedAt,
    });
  }

  #remaining(targetKeyId: string) {
    const rows = this.#candidates(targetKeyId);
    const devices = rows.filter(({ table }) => table === "devices").length;
    return {
      devicesRemaining: devices,
      pendingRemaining: rows.length - devices,
    };
  }

  #sealedToken({ table, key }: RowPosition): SealedToken | undefined {
    return table === "devices"
      ? this.#devices.get(key)?.sealedToken
      : this.#pending.get(key as SecretHash)?.sealedToken;
  }

  /** Pending proofs first, and each table by key. */
  #candidates(targetKeyId: string): RewrapCandidate[] {
    const pending = [...this.#pending.values()].map(
      (row): RewrapCandidate => ({
        table: "pending_proofs",
        key: row.handleHash,
        provider:
          row.purpose === "enrollment"
            ? row.provider
            : (this.#devices.get(row.deviceId)?.device.provider ?? null),
        sealedToken: row.sealedToken,
      }),
    );
    const devices = [...this.#devices.values()].map(
      ({ device, sealedToken }): RewrapCandidate => ({
        table: "devices",
        key: device.deviceId,
        provider: device.provider,
        sealedToken,
      }),
    );
    const byKey = (a: RowPosition, b: RowPosition) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    const prefix = sealedTokenPrefix(targetKeyId);
    return [...pending.sort(byKey), ...devices.sort(byKey)].filter(
      ({ sealedToken }) => !sealedToken.startsWith(prefix),
    );
  }
}

function isAfter(row: RowPosition, position: RowPosition | null): boolean {
  if (!position) return true;
  if (row.table !== position.table) return row.table === "devices";
  return row.key > position.key;
}
