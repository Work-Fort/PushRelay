/**
 * Domain models. Secrets never appear here in the clear: credentials are kept
 * as hashes and provider tokens only sealed. The brands make the compiler
 * refuse a raw secret where a hash or a sealed token belongs.
 */

/** Base64url SHA-256 of a high-entropy secret. Make one with `hashSecret`. */
export type SecretHash = string & { readonly __brand: "SecretHash" };

/** A provider token encrypted by a SecretBoxPort. */
export type SealedToken = string & { readonly __brand: "SealedToken" };

/**
 * One of 256 independent parts of the store, "00" to "ff". A device and all that
 * belongs to it are in one shard, which the device's tokens name.
 */
export type Shard = string & { readonly __brand: "Shard" };

/** Milliseconds since the Unix epoch. */
export type EpochMillis = number;

export type Provider = "fcm" | "apns";

/** An enrolled device. */
export interface Device {
  readonly deviceId: string;
  readonly provider: Provider;
  /** Counts the provider tokens of the device. Starts at 1. */
  readonly providerGeneration: number;
}

interface PendingProofBase {
  readonly handleHash: SecretHash;
  readonly challengeHash: SecretHash;
  /** The proposed provider token, not in use until the challenge is proven. */
  readonly sealedToken: SealedToken;
  readonly expiresAt: EpochMillis;
}

/** A begun enrollment, waiting for its challenge. */
export interface PendingEnrollment extends PendingProofBase {
  readonly purpose: "enrollment";
  readonly provider: Provider;
}

/** A begun token rotation, bound to the generation that it replaces. */
export interface PendingRotation extends PendingProofBase {
  readonly purpose: "rotation";
  readonly deviceId: string;
  readonly fromGeneration: number;
}

export type PendingProof = PendingEnrollment | PendingRotation;

/** The right of one Fort to wake one device. */
export interface Registration {
  readonly registrationId: string;
  readonly generation: number;
  readonly deviceId: string;
  readonly wakeTokenHash: SecretHash;
  /** RFC 7638 thumbprint of the only key that may use the grant. */
  readonly senderKeyThumbprint: string;
  readonly expiresAt: EpochMillis;
}

/** What a wake token stands for. */
export type WakeGrant = Pick<
  Registration,
  "registrationId" | "generation" | "senderKeyThumbprint" | "expiresAt"
>;

/** Where a wake goes, as it was when the wake was admitted. */
export interface WakeDestination extends Device {
  readonly sealedToken: SealedToken;
}
