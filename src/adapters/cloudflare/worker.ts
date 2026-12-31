import {
  advanceKeyRotation,
  createMisconfiguredHandler,
  createRelayHandler,
  type FcmProviderPort,
  type RelayDeps,
  type SecretBoxPort,
} from "../../core/index.js";
import {
  readFcmBrokerConfig,
  usesTokenBroker,
  type FcmSettings,
} from "../fcm/config.js";
import { FcmSender } from "../fcm/fcm-sender.js";
import { createServiceAccountSigner } from "../fcm/signer.js";
import { TokenGrants } from "../fcm/token-grants.js";
import { consoleEvents } from "../console-events.js";
import { readStandby } from "../standby.js";
import { systemClock } from "../system-clock.js";
import {
  unconfiguredApns,
  unconfiguredFcm,
  unconfiguredSecretBox,
} from "../unconfigured.js";
import { AesGcmSecretBox } from "../webcrypto/aes-gcm-secret-box.js";
import { DurableObjectKeyRotationStore } from "./durable-object-key-rotation-store.js";
import { DurableObjectRateLimiter } from "./durable-object-rate-limiter.js";
import { DurableObjectStore } from "./durable-object-store.js";
import type { KeyRotationObject } from "./key-rotation-object.js";
import type { RateLimiterObject } from "./rate-limiter-object.js";
import type { RelayStoreObject } from "./relay-store-object.js";
import {
  DurableObjectTokenSource,
  type TokenCoordinatorObject,
} from "./token-coordinator-object.js";

export { KeyRotationObject } from "./key-rotation-object.js";
export { RateLimiterObject } from "./rate-limiter-object.js";
export { RelayStoreObject } from "./relay-store-object.js";
export { TokenCoordinatorObject } from "./token-coordinator-object.js";

export interface Env extends FcmSettings {
  /** The relay's public origin, for example "https://relay.example.com". */
  readonly RELAY_ORIGIN: string;
  /** "true" fences this deployment off, except for revocations. */
  readonly RELAY_STANDBY?: string;
  readonly RELAY_STORE: DurableObjectNamespace<RelayStoreObject>;
  readonly RATE_LIMITER: DurableObjectNamespace<RateLimiterObject>;
  readonly KEY_ROTATION: DurableObjectNamespace<KeyRotationObject>;
  readonly TOKEN_COORDINATOR: DurableObjectNamespace<TokenCoordinatorObject>;
  /**
   * Secret: the keyring that encrypts provider tokens at rest, as JSON. See
   * AesGcmSecretBox.create.
   */
  readonly PROVIDER_TOKEN_KEYS?: string;
  /** Secret: the JSON key file of a service account that may send with FCM. */
  readonly FCM_SERVICE_ACCOUNT?: string;
  /** The Android app that gets pushes, for example "com.example.app". */
  readonly FCM_ANDROID_PACKAGE?: string;
  /** Instead of the service account: the token broker's origin. */
  readonly FCM_TOKEN_BROKER_ORIGIN?: string;
  readonly FCM_TOKEN_BROKER_ENVIRONMENT?: string;
  /** Secret: the keys that sign requests to the broker. See parseCallerKeys. */
  readonly FCM_TOKEN_BROKER_KEYS?: string;
  /** The Firebase project that the broker's tokens are for. */
  readonly FCM_PROJECT_ID?: string;
}

/** Kept between requests, for its access token. */
let fcmSender: FcmSender | undefined;
let tokenGrants: TokenGrants | undefined;

const outgoingFetch = (request: Request) => fetch(request);

/** Fails only when something is sent, so the rest works without FCM. */
const fcmWithServiceAccount = (env: Env): FcmProviderPort => ({
  provider: "fcm",
  send: async (message) => {
    const { FCM_SERVICE_ACCOUNT, FCM_ANDROID_PACKAGE } = env;
    if (!FCM_SERVICE_ACCOUNT || !FCM_ANDROID_PACKAGE) {
      return unconfiguredFcm.send(message);
    }
    fcmSender ??= new FcmSender({
      signer: createServiceAccountSigner(FCM_SERVICE_ACCOUNT),
      androidPackage: FCM_ANDROID_PACKAGE,
      clock: systemClock,
      fetch: outgoingFetch,
    });
    return fcmSender.send(message);
  },
});

type FcmPorts = Pick<RelayDeps, "fcm" | "permission">;

/**
 * Without a token broker, nothing needs a permission to act. Throws a
 * ConfigurationError if the broker's settings are wrong.
 */
function fcmPorts(env: Env): FcmPorts {
  if (!usesTokenBroker(env)) {
    return { fcm: fcmWithServiceAccount(env), permission: null };
  }
  if (!tokenGrants || !fcmSender) {
    const { projectId, androidPackage } = readFcmBrokerConfig(env);
    tokenGrants = new TokenGrants(
      projectId,
      new DurableObjectTokenSource(env.TOKEN_COORDINATOR),
      systemClock,
    );
    fcmSender = new FcmSender({
      accessTokens: tokenGrants,
      androidPackage,
      clock: systemClock,
      fetch: outgoingFetch,
    });
  }
  return { fcm: fcmSender, permission: tokenGrants };
}

const secretBox = async (env: Env): Promise<SecretBoxPort> =>
  env.PROVIDER_TOKEN_KEYS
    ? AesGcmSecretBox.create(env.PROVIDER_TOKEN_KEYS)
    : unconfiguredSecretBox;

export default {
  async fetch(request, env) {
    let configured: FcmPorts & Pick<RelayDeps, "standby">;
    try {
      configured = { ...fcmPorts(env), standby: readStandby(env) };
    } catch (error) {
      // Also for revocations, so that no request hides the mistake.
      const refuse = createMisconfiguredHandler(error, {
        origin: env.RELAY_ORIGIN,
        events: consoleEvents,
      });
      return refuse(request);
    }
    const handle = createRelayHandler({
      origin: env.RELAY_ORIGIN,
      store: new DurableObjectStore(env.RELAY_STORE),
      ...configured,
      apns: unconfiguredApns,
      clock: systemClock,
      rateLimiter: new DurableObjectRateLimiter(env.RATE_LIMITER),
      secretBox: await secretBox(env),
      events: consoleEvents,
      // Set by Cloudflare, which overwrites what a client sends.
      clientAddress: (request) => request.headers.get("CF-Connecting-IP"),
    });
    return handle(request);
  },

  /** Rewraps stored provider tokens. Nothing on the network can start it. */
  async scheduled(_controller, env) {
    await advanceKeyRotation({
      store: new DurableObjectKeyRotationStore(
        env.RELAY_STORE,
        env.KEY_ROTATION,
      ),
      secretBox: await secretBox(env),
      clock: systemClock,
      events: consoleEvents,
    });
  },
} satisfies ExportedHandler<Env>;
