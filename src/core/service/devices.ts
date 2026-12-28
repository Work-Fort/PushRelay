import {
  createOpaqueToken,
  randomShard,
  shardOfToken,
} from "../crypto/opaque-token.js";
import {
  parseEd25519PublicJwk,
  thumbprintOf,
} from "../crypto/ed25519-jwk.js";
import { hashSecret } from "../crypto/secret-hash.js";
import { RelayError } from "../domain/errors.js";
import type { Device, EpochMillis, Provider, Shard } from "../domain/models.js";
import type { ShardStorePort } from "../ports/index.js";
import { beginProof, type Begun, type ServiceDeps } from "./pending.js";

/** Lifetime of a grant: the default, and also the longest there is. */
export const maxGrantTtlSeconds = 30 * 24 * 60 * 60;

/** A device that showed its credential. */
export interface AuthenticatedDevice extends Device {
  readonly shard: Shard;
  readonly store: ShardStorePort;
}

export async function authenticateDevice(
  deps: ServiceDeps,
  credential: string | null,
): Promise<AuthenticatedDevice> {
  const shard = credential === null ? null : shardOfToken(credential);
  if (credential === null || shard === null) {
    throw new RelayError("invalid_device_credential");
  }
  const store = deps.store.forShard(shard);
  const device = await store.findDevice(await hashSecret(credential));
  if (!device) throw new RelayError("invalid_device_credential");
  await deps.limits.take(["manage-device", device.deviceId]);
  return { ...device, shard, store };
}

export function beginEnrollment(
  deps: ServiceDeps,
  request: {
    readonly provider: Provider;
    readonly providerToken: string;
    readonly address: string | null;
  },
): Promise<Begun> {
  return beginProof(deps, {
    ...request,
    shard: randomShard(),
    purpose: { purpose: "enrollment" },
  });
}

export interface PendingAnswer {
  readonly pendingHandle: string;
  readonly challenge: string;
}

export async function completeEnrollment(
  deps: ServiceDeps,
  { pendingHandle, challenge }: PendingAnswer,
): Promise<{
  readonly deviceCredential: string;
  readonly deviceId: string;
  readonly providerGeneration: number;
}> {
  const shard = shardOfToken(pendingHandle);
  if (!shard) throw new RelayError("pending_refused");
  const deviceCredential = createOpaqueToken(shard);
  const result = await deps.store.forShard(shard).completeEnrollment({
    handleHash: await hashSecret(pendingHandle),
    challengeHash: await hashSecret(challenge),
    deviceId: `dev_${crypto.randomUUID()}`,
    credentialHash: await hashSecret(deviceCredential),
    now: deps.clock.now(),
  });
  if (result.kind === "refused") throw new RelayError("pending_refused");
  const { deviceId, providerGeneration } = result.device;
  return { deviceCredential, deviceId, providerGeneration };
}

export function beginRotation(
  deps: ServiceDeps,
  device: AuthenticatedDevice,
  request: { readonly providerToken: string; readonly address: string | null },
): Promise<Begun> {
  return beginProof(deps, {
    ...request,
    shard: device.shard,
    provider: device.provider,
    purpose: {
      purpose: "rotation",
      deviceId: device.deviceId,
      fromGeneration: device.providerGeneration,
    },
  });
}

/** Returns the new provider generation. */
export async function completeRotation(
  deps: ServiceDeps,
  device: AuthenticatedDevice,
  { pendingHandle, challenge }: PendingAnswer,
): Promise<number> {
  if (shardOfToken(pendingHandle) !== device.shard) {
    throw new RelayError("pending_refused");
  }
  const result = await device.store.completeRotation({
    handleHash: await hashSecret(pendingHandle),
    challengeHash: await hashSecret(challenge),
    deviceId: device.deviceId,
    now: deps.clock.now(),
  });
  switch (result.kind) {
    case "completed":
      return result.device.providerGeneration;
    case "refused":
      throw new RelayError("pending_refused");
    case "revoked":
      throw new RelayError("invalid_device_credential");
  }
}

export async function createRegistration(
  deps: ServiceDeps,
  device: AuthenticatedDevice,
  request: {
    readonly senderPublicKeyJwk: unknown;
    readonly ttlSeconds: number | undefined;
  },
): Promise<{
  readonly registrationId: string;
  readonly generation: number;
  readonly wakeToken: string;
  readonly expiresAt: EpochMillis;
}> {
  const jwk = parseEd25519PublicJwk(request.senderPublicKeyJwk);
  const ttlSeconds = request.ttlSeconds ?? maxGrantTtlSeconds;
  if (!jwk || ttlSeconds === 0) throw new RelayError("invalid_request");

  const wakeToken = createOpaqueToken(device.shard);
  const registration = {
    registrationId: `reg_${crypto.randomUUID()}`,
    // A grant is replaced and never renewed, so there is no second one.
    generation: 1,
    expiresAt:
      deps.clock.now() + Math.min(ttlSeconds, maxGrantTtlSeconds) * 1000,
  };
  const created = await device.store.createRegistration({
    ...registration,
    deviceId: device.deviceId,
    wakeTokenHash: await hashSecret(wakeToken),
    senderKeyThumbprint: await thumbprintOf(jwk),
  });
  if (!created) throw new RelayError("invalid_device_credential");
  return { ...registration, wakeToken };
}
