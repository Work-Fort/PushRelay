import type {
  Device,
  EpochMillis,
  PendingProof,
  Registration,
  SecretHash,
  Shard,
  WakeDestination,
  WakeGrant,
} from "../domain/models.js";
import type { Permission } from "./permission.js";

export interface CompletePending {
  readonly handleHash: SecretHash;
  readonly challengeHash: SecretHash;
  readonly now: EpochMillis;
}

export interface CompleteEnrollment extends CompletePending {
  /** ID and credential for the new device. */
  readonly deviceId: string;
  readonly credentialHash: SecretHash;
}

export interface CompleteRotation extends CompletePending {
  /** The device that the caller authenticated as. */
  readonly deviceId: string;
}

/** `refused` never says why, and changes nothing. */
export type CompletionResult =
  | { readonly kind: "completed"; readonly device: Device }
  | { readonly kind: "refused" };

/** `revoked` if the device doesn't exist any more, whatever the handle. */
export type RotationResult = CompletionResult | { readonly kind: "revoked" };

export interface ClaimProof {
  /** Hash over the sender key's thumbprint and the proof's jti. */
  readonly proofHash: SecretHash;
  /** When the proof is too old to be accepted anyway. */
  readonly expiresAt: EpochMillis;
  readonly now: EpochMillis;
}

export interface BeginWake {
  readonly registrationId: string;
  readonly generation: number;
  readonly idempotencyKeyHash: SecretHash;
  /** New and random for each attempt. Only this attempt can finish itself. */
  readonly attemptId: string;
  readonly now: EpochMillis;
  /** From then on another attempt may take over, if this one never finishes. */
  readonly leaseExpiresAt: EpochMillis;
  /** How long an accepted key is remembered. */
  readonly keyExpiresAt: EpochMillis;
}

export type BeginWakeResult =
  /** The caller has to send, and then call `finishWake`. */
  | { readonly kind: "started"; readonly destination: WakeDestination }
  /** Already accepted with this key: don't send again. */
  | { readonly kind: "duplicate" }
  /** Another attempt with this key is still sending; its outcome is open. */
  | { readonly kind: "in_flight" }
  /** The current provider generation is dead. */
  | { readonly kind: "gone" }
  /** The registration was revoked, replaced or has expired. */
  | { readonly kind: "revoked" };

export interface FinishWake {
  readonly registrationId: string;
  readonly idempotencyKeyHash: SecretHash;
  readonly attemptId: string;
  /** False frees the key, so that a retry sends. */
  readonly accepted: boolean;
}

/**
 * Durable state of the relay, in shards that share nothing. Tokens name their
 * shard (see `shardOfToken`), so the store itself only ever gets hashes.
 */
export interface StorePort {
  /**
   * With a `permission`, each method of `shardChanges` compares its end with the
   * store's own clock in the same atomic step that saves the change. Too late, it
   * changes nothing and throws a PermissionExpiredError.
   */
  forShard(shard: Shard, permission?: Permission): ShardStorePort;
}

/** The methods of ShardStorePort that change something. */
export const shardChanges = [
  "createPending",
  "completeEnrollment",
  "completeRotation",
  "createRegistration",
  "revokeRegistration",
  "revokeDevice",
  "claimProof",
  "beginWake",
  "finishWake",
  "markProviderGone",
] as const satisfies readonly (keyof ShardStorePort)[];

export type ShardChange = (typeof shardChanges)[number];

/**
 * One shard: some devices with everything that belongs to them. No operation
 * needs a second shard. That holds for used proofs too, since a proof is bound to
 * one wake token by its `ath`.
 *
 * Every method is one atomic, strongly consistent (linearizable) step: it sees
 * everything that finished before it, and of concurrent calls that compete for
 * the same thing exactly one wins. Eventually consistent storage can't implement
 * this. The methods are whole decisions, not reads and writes, so that no caller
 * can put a check and its effect in different transactions.
 *
 * Something expires at its `expiresAt`: it no longer counts when
 * `now >= expiresAt`, whether or not it was deleted yet.
 *
 * test/support/store-contract.ts has the tests that each implementation passes.
 */
export interface ShardStorePort {
  /**
   * Stores a begun enrollment or rotation. False, without effect, if the device
   * of a rotation doesn't exist any more.
   */
  createPending(pending: PendingProof): Promise<boolean>;

  /**
   * Uses up an enrollment's handle and challenge, together and once, and creates
   * the device at provider generation 1.
   */
  completeEnrollment(input: CompleteEnrollment): Promise<CompletionResult>;

  /**
   * Uses up a rotation's handle and challenge, puts the proposed token in use
   * and raises the provider generation by one. Refused unless the device still
   * has the generation at which the rotation began.
   */
  completeRotation(input: CompleteRotation): Promise<RotationResult>;

  /** The device of a credential, or null if it is unknown or revoked. */
  findDevice(credentialHash: SecretHash): Promise<Device | null>;

  /** False if the device doesn't exist any more. */
  createRegistration(registration: Registration): Promise<boolean>;

  /** Ends a registration of this device. Not an error if there is none. */
  revokeRegistration(deviceId: string, registrationId: string): Promise<void>;

  /** Ends the device with its token, registrations and pending rotations. */
  revokeDevice(deviceId: string): Promise<void>;

  /** The grant of a wake token, or null if unknown, expired or revoked. */
  findGrant(
    wakeTokenHash: SecretHash,
    now: EpochMillis,
  ): Promise<WakeGrant | null>;

  /** True for the first use of a DPoP proof, false for a replay. */
  claimProof(input: ClaimProof): Promise<boolean>;

  /**
   * Checks the registration again, claims the idempotency key within it and
   * reads the destination.
   */
  beginWake(input: BeginWake): Promise<BeginWakeResult>;

  /** Settles an attempt. No effect if another attempt took over. */
  finishWake(input: FinishWake): Promise<void>;

  /**
   * Records that the provider declared a token dead. False, without effect, if
   * the device has another provider generation by now.
   */
  markProviderGone(
    deviceId: string,
    providerGeneration: number,
  ): Promise<boolean>;
}
