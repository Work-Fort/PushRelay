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
  ImportResult,
  PendingProof,
  Registration,
  RotationResult,
  SecretHash,
  Shard,
  ShardSnapshot,
  ShardStorePort,
  SnapshotPort,
  StorePort,
  WakeGrant,
} from "../../core/index.js";
import type { RelayStoreObject } from "./relay-store-object.js";

/** The name of the object that holds a shard. Changing it loses the data. */
export function shardObjectName(shard: Shard): string {
  return `relay-${shard}`;
}

/** StorePort with one RelayStoreObject for each shard. */
export class DurableObjectStore implements StorePort, SnapshotPort {
  constructor(
    private readonly namespace: DurableObjectNamespace<RelayStoreObject>,
  ) {}

  forShard(shard: Shard): ShardStorePort {
    return new DurableObjectShard(this.namespace, shard);
  }

  async exportShardSnapshot(shard: Shard): Promise<ShardSnapshot> {
    return this.#object(shard).exportShardSnapshot(shard);
  }

  async importShardSnapshot(
    shard: Shard,
    snapshot: unknown,
  ): Promise<ImportResult> {
    return this.#object(shard).importShardSnapshot(shard, snapshot);
  }

  #object(shard: Shard): DurableObjectStub<RelayStoreObject> {
    return this.namespace.get(this.namespace.idFromName(shardObjectName(shard)));
  }
}

class DurableObjectShard implements ShardStorePort {
  readonly #namespace: DurableObjectNamespace<RelayStoreObject>;
  readonly #shard: Shard;

  constructor(
    namespace: DurableObjectNamespace<RelayStoreObject>,
    shard: Shard,
  ) {
    this.#namespace = namespace;
    this.#shard = shard;
  }

  /** A new stub each time: one that has thrown may stay broken. */
  get #object(): DurableObjectStub<RelayStoreObject> {
    return this.#namespace.get(
      this.#namespace.idFromName(shardObjectName(this.#shard)),
    );
  }

  async createPending(pending: PendingProof): Promise<boolean> {
    return this.#object.createPending(pending);
  }

  async completeEnrollment(
    input: CompleteEnrollment,
  ): Promise<CompletionResult> {
    return this.#object.completeEnrollment(input);
  }

  async completeRotation(input: CompleteRotation): Promise<RotationResult> {
    return this.#object.completeRotation(input);
  }

  async findDevice(credentialHash: SecretHash): Promise<Device | null> {
    return this.#object.findDevice(credentialHash);
  }

  async createRegistration(registration: Registration): Promise<boolean> {
    return this.#object.createRegistration(registration);
  }

  async revokeRegistration(
    deviceId: string,
    registrationId: string,
  ): Promise<void> {
    await this.#object.revokeRegistration(deviceId, registrationId);
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.#object.revokeDevice(deviceId);
  }

  async findGrant(
    wakeTokenHash: SecretHash,
    now: EpochMillis,
  ): Promise<WakeGrant | null> {
    return this.#object.findGrant(wakeTokenHash, now);
  }

  async claimProof(input: ClaimProof): Promise<boolean> {
    return this.#object.claimProof(input);
  }

  async beginWake(input: BeginWake): Promise<BeginWakeResult> {
    return this.#object.beginWake(input);
  }

  async finishWake(input: FinishWake): Promise<void> {
    await this.#object.finishWake(input);
  }

  async markProviderGone(
    deviceId: string,
    providerGeneration: number,
  ): Promise<boolean> {
    return this.#object.markProviderGone(deviceId, providerGeneration);
  }
}
