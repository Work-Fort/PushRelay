import {
  createFixedOriginFetch,
  pendingTtlMillis,
  type ClockPort,
  type FcmProviderPort,
  type Fetch,
  type PushMessage,
  type PushResult,
} from "../../core/index.js";
import { AccessTokens, type FcmAccessTokens } from "./access-token.js";
import { readAnswer, type Answer } from "./answer.js";
import { checkProjectId } from "./config.js";
import type { FcmSigner } from "./signer.js";
import { requestTimeoutMillis } from "./token-source.js";

const fcmOrigin = "https://fcm.googleapis.com";
const fcmErrorType = "type.googleapis.com/google.firebase.fcm.v1.FcmError";
/**
 * No step of `send` begins later than that. With the timeouts of the last one it
 * still fits in the lease of a wake.
 */
const sendMillis = 30 * 1000;
/** How long FCM keeps a wake for a device that is offline. */
const wakeTtlSeconds = 24 * 60 * 60;
/** FCM asks for at least a minute when a quota is exceeded. */
const quotaRetrySeconds = 60;

export type FcmConfig = (
  | {
      /** Signs for a service account that may send with FCM. */
      readonly signer: FcmSigner;
    }
  | { readonly accessTokens: FcmAccessTokens }
) & {
  /** The only Android app that gets pushes. */
  readonly androidPackage: string;
  readonly clock: ClockPort;
  readonly fetch: Fetch;
};

/**
 * Sends with the FCM HTTP v1 API, to one app of one Firebase project. Keep the
 * instance: it caches its access token.
 */
export class FcmSender implements FcmProviderPort {
  readonly provider = "fcm";
  readonly #accessTokens: FcmAccessTokens;
  readonly #fetch: ReturnType<typeof createFixedOriginFetch>;

  /** Throws a ConfigurationError if the project ID is malformed. */
  constructor(private readonly config: FcmConfig) {
    this.#accessTokens =
      "signer" in config
        ? new AccessTokens(config.signer, config.clock, config.fetch)
        : config.accessTokens;
    checkProjectId(this.#accessTokens.projectId);
    this.#fetch = createFixedOriginFetch(fcmOrigin, config.fetch);
  }

  async send(message: PushMessage): Promise<PushResult> {
    const deadline = this.config.clock.now() + sendMillis;
    const first = await this.#attempt(message, deadline);
    // The access token can be revoked before its end, so try with a new one.
    const last =
      first === "unauthorized" ? await this.#attempt(message, deadline) : first;
    return typeof last === "string" ? { kind: "misconfigured" } : last;
  }

  async #attempt(
    message: PushMessage,
    deadline: number,
  ): Promise<PushResult | "unauthorized" | "still_unauthorized"> {
    const timeout = () =>
      Math.min(requestTimeoutMillis, deadline - this.config.clock.now());
    if (timeout() <= 0) return { kind: "unavailable" };
    const token = await this.#accessTokens.get(timeout());
    if (token.kind === "unavailable") return token;
    if (token.kind === "failed") {
      return this.#temporary(token.answer) ?? { kind: "misconfigured" };
    }
    const { accessToken, replacesRefused } = token;
    const timeoutMillis = timeout();
    if (timeoutMillis <= 0) return { kind: "unavailable" };
    const answer = await readAnswer(() =>
      this.#fetch(`/v1/projects/${this.#accessTokens.projectId}/messages:send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(toFcm(message, this.config.androidPackage)),
        signal: AbortSignal.timeout(timeoutMillis),
      }),
    );
    if (answer?.status === 200) return { kind: "accepted" };
    if (answer?.status === 401) {
      this.#accessTokens.forget(accessToken);
      // One new token for each send is enough.
      return replacesRefused ? "still_unauthorized" : "unauthorized";
    }
    return this.#temporary(answer) ?? permanent(answer);
  }

  /** The result for an answer that says nothing about the request itself. */
  #temporary(answer: Answer): PushResult | null {
    if (!answer) return { kind: "unavailable" };
    const { status, retryAfter } = answer;
    if (status !== 408 && status !== 429 && status < 500) return null;
    const seconds =
      parseRetryAfter(retryAfter, this.config.clock.now()) ??
      (status === 429 ? quotaRetrySeconds : undefined);
    return seconds === undefined
      ? { kind: "unavailable" }
      : { kind: "unavailable", retryAfterSeconds: seconds };
  }
}

/** Only data, so that Android shows nothing and wakes the app instead. */
function toFcm(
  { providerToken, payload, urgency }: PushMessage,
  androidPackage: string,
) {
  const ttlSeconds =
    "challenge" in payload ? pendingTtlMillis / 1000 : wakeTtlSeconds;
  return {
    message: {
      token: providerToken,
      // FCM has only strings in its data.
      data: { ...payload, v: String(payload.v) },
      android: {
        priority: urgency === "high" ? "HIGH" : "NORMAL",
        ttl: `${ttlSeconds}s`,
        restricted_package_name: androidPackage,
      },
    },
  };
}

/**
 * Only 404 with FCM's own UNREGISTERED means a dead token. A plain 404 can also
 * come from a wrong project, which must not end every device.
 */
function permanent(answer: Answer): PushResult {
  const status = answer?.status;
  const code = fcmErrorCode(answer?.json);
  if (status === 404 && code === "UNREGISTERED") return { kind: "unregistered" };
  if (status === 400 || code === "SENDER_ID_MISMATCH") {
    return { kind: "rejected" };
  }
  return { kind: "misconfigured" };
}

function fcmErrorCode(json: unknown): unknown {
  const details = (json as { error?: { details?: unknown } } | null | undefined)
    ?.error?.details;
  if (!Array.isArray(details)) return undefined;
  return details.find((detail) => detail?.["@type"] === fcmErrorType)?.errorCode;
}

/** Seconds, or a date (RFC 9110, section 10.2.3). */
function parseRetryAfter(
  value: string | null,
  now: number,
): number | undefined {
  if (value === null) return undefined;
  if (/^\d{1,9}$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isNaN(date)
    ? undefined
    : Math.max(0, Math.ceil((date - now) / 1000));
}
