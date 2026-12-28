import { PermissionExpiredError } from "../../core/index.js";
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
  Permission,
  Registration,
  RotationResult,
  SecretHash,
  Shard,
  ShardChange,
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

  forShard(shard: Shard, permission?: Permission): ShardStorePort {
    return new DurableObjectShard(this.namespace, shard, permission);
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
  readonly #permission: Permission | undefined;

  constructor(
    namespace: DurableObjectNamespace<RelayStoreObject>,
    shard: Shard,
    permission: Permission | undefined,
  ) {
    this.#namespace = namespace;
    this.#shard = shard;
    this.#permission = permission;
  }

  /** A new stub each time: one that has thrown may stay broken. */
  get #object(): DurableObjectStub<RelayStoreObject> {
    return this.#namespace.get(
      this.#namespace.idFromName(shardObjectName(this.#shard)),
    );
  }

  /** The object checks the permission itself, in the turn that saves. */
  async #change<Name extends ShardChange>(
    name: Name,
    ...input: Parameters<ShardStorePort[Name]>
  ): Promise<Awaited<ReturnType<ShardStorePort[Name]>>> {
    // The types of RPC can't express a result that depends on the name.
    const outcome = (await this.#object.change(
      name,
      input,
      this.#permission?.expiresAt ?? null,
    )) as { permitted: false } | { permitted: true; result: unknown };
    if (!outcome.permitted) throw new PermissionExpiredError();
    return outcome.result as Awaited<ReturnType<ShardStorePort[Name]>>;
  }

  async createPending(pending: PendingProof): Promise<boolean> {
    return this.#change("createPending", pending);
  }

  async completeEnrollment(
    input: CompleteEnrollment,
  ): Promise<CompletionResult> {
    return this.#change("completeEnrollment", input);
  }

  async completeRotation(input: CompleteRotation): Promise<RotationResult> {
    return this.#change("completeRotation", input);
  }

  async findDevice(credentialHash: SecretHash): Promise<Device | null> {
    return this.#object.findDevice(credentialHash);
  }

  async createRegistration(registration: Registration): Promise<boolean> {
    return this.#change("createRegistration", registration);
  }

  async revokeRegistration(
    deviceId: string,
    registrationId: string,
  ): Promise<void> {
    await this.#change("revokeRegistration", deviceId, registrationId);
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.#change("revokeDevice", deviceId);
  }

  async findGrant(
    wakeTokenHash: SecretHash,
    now: EpochMillis,
  ): Promise<WakeGrant | null> {
    return this.#object.findGrant(wakeTokenHash, now);
  }

  async claimProof(input: ClaimProof): Promise<boolean> {
    return this.#change("claimProof", input);
  }

  async beginWake(input: BeginWake): Promise<BeginWakeResult> {
    return this.#change("beginWake", input);
  }

  async finishWake(input: FinishWake): Promise<void> {
    await this.#change("finishWake", input);
  }

  async markProviderGone(
    deviceId: string,
    providerGeneration: number,
  ): Promise<boolean> {
    return this.#change("markProviderGone", deviceId, providerGeneration);
  }
}
