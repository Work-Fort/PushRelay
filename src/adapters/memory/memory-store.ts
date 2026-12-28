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
  Registration,
  RotationResult,
  SealedToken,
  SecretHash,
  Shard,
  ShardStorePort,
  StorePort,
  WakeGrant,
} from "../../core/index.js";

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
export class MemoryStore implements StorePort {
  readonly #shards = new Map<Shard, MemoryShard>();

  forShard(shard: Shard): ShardStorePort {
    const store = this.#shards.get(shard) ?? new MemoryShard();
    this.#shards.set(shard, store);
    return store;
  }
}

/**
 * No method awaits anything, so each runs as one step and is atomic. Expired
 * entries are ignored but never deleted.
 */
class MemoryShard implements ShardStorePort {
  readonly #pending = new Map<SecretHash, PendingProof>();
  readonly #devices = new Map<string, DeviceRow>();
  readonly #registrations = new Map<string, Registration>();
  /** By registration ID, then by idempotency key. */
  readonly #wakes = new Map<string, Map<SecretHash, WakeRow>>();
  readonly #proofs = new Map<SecretHash, EpochMillis>();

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
}
