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
  SecretHash,
  StorePort,
  WakeGrant,
} from "../../core/index.js";
import type { RelayStoreObject } from "./relay-store-object.js";

/**
 * StorePort over RelayStoreObject. All state is in one object, which makes every
 * step strongly consistent and limits the relay to what one object can handle.
 * Splitting it needs identifiers that name their shard.
 */
export class DurableObjectStore implements StorePort {
  readonly #namespace: DurableObjectNamespace<RelayStoreObject>;

  constructor(namespace: DurableObjectNamespace<RelayStoreObject>) {
    this.#namespace = namespace;
  }

  /** A new stub each time: one that has thrown may stay broken. */
  get #object(): DurableObjectStub<RelayStoreObject> {
    return this.#namespace.get(this.#namespace.idFromName("relay"));
  }

  async createPending(pending: PendingProof): Promise<void> {
    await this.#object.createPending(pending);
  }

  async completeEnrollment(
    input: CompleteEnrollment,
  ): Promise<CompletionResult> {
    return this.#object.completeEnrollment(input);
  }

  async completeRotation(input: CompleteRotation): Promise<CompletionResult> {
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
