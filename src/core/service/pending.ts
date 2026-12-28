import { createOpaqueToken, randomSecret } from "../crypto/opaque-token.js";
import { hashSecret } from "../crypto/secret-hash.js";
import { ConfigurationError, RelayError } from "../domain/errors.js";
import type {
  EpochMillis,
  PendingEnrollment,
  PendingRotation,
  Provider,
  Shard,
} from "../domain/models.js";
import type {
  ApnsProviderPort,
  ClockPort,
  FcmProviderPort,
  PushMessage,
  PushResult,
  SecretBoxPort,
  StorePort,
} from "../ports/index.js";
import { addressKey, targetKey, type Limits } from "./limits.js";

export const pendingTtlMillis = 5 * 60 * 1000;

export interface ServiceDeps {
  readonly store: StorePort;
  readonly fcm: FcmProviderPort;
  readonly apns: ApnsProviderPort;
  readonly clock: ClockPort;
  readonly secretBox: SecretBoxPort;
  readonly limits: Limits;
}

export interface Begun {
  readonly pendingHandle: string;
  readonly expiresAt: EpochMillis;
}

export function sendPush(
  deps: ServiceDeps,
  provider: Provider,
  message: PushMessage,
): Promise<PushResult> {
  return deps[provider].send(message);
}

/**
 * The provider tokens that can be one. Never starts with a dot, because APNs has
 * the token in a path.
 */
export function checkProviderToken(token: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_:.-]{0,4095}$/.test(token)) {
    throw new RelayError("invalid_request");
  }
}

type Purpose =
  | Pick<PendingEnrollment, "purpose">
  | Pick<PendingRotation, "purpose" | "deviceId" | "fromGeneration">;

/**
 * Stores a proposed provider token and pushes a challenge to it. The answer has
 * the handle but not the challenge, and the push the challenge but not the
 * handle: only who gets both has the token's device.
 */
export async function beginProof(
  deps: ServiceDeps,
  request: {
    readonly shard: Shard;
    readonly provider: Provider;
    readonly providerToken: string;
    readonly address: string | null;
    readonly purpose: Purpose;
  },
): Promise<Begun> {
  const { shard, provider, providerToken, purpose } = request;
  checkProviderToken(providerToken);
  await deps.limits.take(
    ["challenge-address", addressKey(request.address)],
    ["challenge-target", targetKey(provider, providerToken)],
    ["challenge-total", ""],
  );

  const pendingHandle = createOpaqueToken(shard);
  const challenge = randomSecret();
  const expiresAt = deps.clock.now() + pendingTtlMillis;
  const proof = {
    handleHash: await hashSecret(pendingHandle),
    challengeHash: await hashSecret(challenge),
    sealedToken: await deps.secretBox.seal(providerToken, provider),
    expiresAt,
  };
  const stored = await deps.store
    .forShard(shard)
    .createPending(
      purpose.purpose === "enrollment"
        ? { ...proof, ...purpose, provider }
        : { ...proof, ...purpose },
    );
  if (!stored) throw new RelayError("invalid_device_credential");

  const result = await sendPush(deps, provider, {
    providerToken,
    payload: { v: 1, challenge },
    urgency: "high",
  });
  switch (result.kind) {
    case "accepted":
    // Not said, because whoever asks hasn't shown yet that the token is theirs.
    case "unregistered":
    case "rejected":
      return { pendingHandle, expiresAt };
    case "unavailable":
      throw RelayError.providerUnavailable(result.retryAfterSeconds);
    case "misconfigured":
      throw new ConfigurationError(`${provider} refused the relay`);
  }
}
