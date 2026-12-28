import { verifyDpopProof } from "../crypto/dpop.js";
import { shardOfToken } from "../crypto/opaque-token.js";
import { hashSecret } from "../crypto/secret-hash.js";
import { ConfigurationError, RelayError } from "../domain/errors.js";
import type {
  EpochMillis,
  Shard,
  WakeDestination,
  WakeGrant,
} from "../domain/models.js";
import type { PushResult, ShardStorePort, StorePort } from "../ports/index.js";
import { targetKey } from "./limits.js";
import { sendPush, type ServiceDeps } from "./pending.js";

/** Longer than a send may take. */
const leaseMillis = 60 * 1000;
/** How long a sender can repeat an Idempotency-Key. */
const keyMillis = 24 * 60 * 60 * 1000;
const inFlightRetrySeconds = 2;

export interface AuthorizedWake {
  readonly grant: WakeGrant;
  readonly store: ShardStorePort;
}

/**
 * Checks a wake token with its DPoP proof and uses up the proof. `shardOf` is
 * there for contract fixtures, whose token has no shard.
 */
export async function authorizeWake(
  store: StorePort,
  request: {
    /** From `Authorization: DPoP`, or null if there was none. */
    readonly wakeToken: string | null;
    readonly proof: string | null;
    readonly url: string;
    readonly now: EpochMillis;
  },
  shardOf: (token: string) => Shard | null = shardOfToken,
): Promise<AuthorizedWake> {
  const { wakeToken, proof, url, now } = request;
  if (wakeToken === null) throw new RelayError("invalid_token");
  if (proof === null) throw new RelayError("invalid_dpop_proof");
  const { thumbprint, jti, expiresAt } = await verifyDpopProof(proof, {
    accessToken: wakeToken,
    method: "POST",
    url,
    now,
  });

  const shard = shardOf(wakeToken);
  if (!shard) throw new RelayError("invalid_token");
  const shardStore = store.forShard(shard);
  const grant = await shardStore.findGrant(await hashSecret(wakeToken), now);
  if (grant?.senderKeyThumbprint !== thumbprint) {
    throw new RelayError("invalid_token");
  }
  // Last, so that only the bound key can fill the list of used proofs.
  const fresh = await shardStore.claimProof({
    proofHash: await hashSecret(`${thumbprint}.${jti}`),
    expiresAt,
    now,
  });
  if (!fresh) throw new RelayError("invalid_dpop_proof");
  return { grant, store: shardStore };
}

/** Wakes the device of a grant. "duplicate" if this key was accepted before. */
export async function wake(
  deps: ServiceDeps,
  { grant, store }: AuthorizedWake,
  request: { readonly idempotencyKey: string; readonly high: boolean },
): Promise<"accepted" | "duplicate"> {
  const { registrationId, generation, senderKeyThumbprint } = grant;
  await deps.limits.take(
    ["wake-registration", registrationId],
    ["wake-sender", senderKeyThumbprint],
  );

  const now = deps.clock.now();
  const attempt = {
    registrationId,
    idempotencyKeyHash: await hashSecret(request.idempotencyKey),
    attemptId: crypto.randomUUID(),
  };
  const begun = await store.beginWake({
    ...attempt,
    generation,
    now,
    leaseExpiresAt: now + leaseMillis,
    keyExpiresAt: now + keyMillis,
  });
  switch (begun.kind) {
    case "duplicate":
      return "duplicate";
    case "in_flight":
      // Not a success: the other attempt may still fail.
      throw RelayError.providerUnavailable(inFlightRetrySeconds);
    case "gone":
      throw new RelayError("device_gone");
    case "revoked":
      throw new RelayError("invalid_token");
    case "started":
      break;
  }

  const { destination } = begun;
  let result: PushResult;
  try {
    result = await sendWake(deps, destination, registrationId, request.high);
  } catch (error) {
    await store.finishWake({ ...attempt, accepted: false });
    throw error;
  }
  await store.finishWake({ ...attempt, accepted: result.kind === "accepted" });

  switch (result.kind) {
    case "accepted":
      return "accepted";
    case "unavailable":
      throw RelayError.providerUnavailable(result.retryAfterSeconds);
    // The token took a challenge before, so it is the relay that has changed.
    case "rejected":
    case "misconfigured":
      throw new ConfigurationError(`${destination.provider} refused the relay`);
    case "unregistered": {
      const current = await store.markProviderGone(
        destination.deviceId,
        destination.providerGeneration,
      );
      // Otherwise the token was rotated meanwhile, and a retry gets the new one.
      throw current
        ? new RelayError("device_gone")
        : RelayError.providerUnavailable();
    }
  }
}

async function sendWake(
  deps: ServiceDeps,
  { provider, sealedToken }: WakeDestination,
  route: string,
  high: boolean,
): Promise<PushResult> {
  const providerToken = await deps.secretBox.open(sealedToken, provider);
  const target = targetKey(provider, providerToken);
  await deps.limits.take(["wake-target", target], ["wake-total", ""]);
  const urgency =
    high && (await deps.limits.allows("wake-target-high", target))
      ? "high"
      : "normal";
  return sendPush(deps, provider, {
    providerToken,
    payload: { v: 1, route },
    urgency,
  });
}
