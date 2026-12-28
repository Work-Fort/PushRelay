import { createRelayHandler, type EventPort } from "../../core/index.js";
import { systemClock } from "../system-clock.js";
import {
  unconfiguredApns,
  unconfiguredFcm,
  unconfiguredSecretBox,
} from "../unconfigured.js";
import { AesGcmSecretBox } from "../webcrypto/aes-gcm-secret-box.js";
import { DurableObjectRateLimiter } from "./durable-object-rate-limiter.js";
import { DurableObjectStore } from "./durable-object-store.js";
import type { RateLimiterObject } from "./rate-limiter-object.js";
import type { RelayStoreObject } from "./relay-store-object.js";

export { RateLimiterObject } from "./rate-limiter-object.js";
export { RelayStoreObject } from "./relay-store-object.js";

export interface Env {
  /** The relay's public origin, for example "https://relay.example.com". */
  readonly RELAY_ORIGIN: string;
  readonly RELAY_STORE: DurableObjectNamespace<RelayStoreObject>;
  readonly RATE_LIMITER: DurableObjectNamespace<RateLimiterObject>;
  /** Secret: 32 random bytes, base64url. Encrypts provider tokens at rest. */
  readonly PROVIDER_TOKEN_KEY?: string;
}

const consoleEvents: EventPort = {
  report: (event) => console.error(JSON.stringify(event)),
};

export default {
  async fetch(request, env) {
    const handle = createRelayHandler({
      origin: env.RELAY_ORIGIN,
      store: new DurableObjectStore(env.RELAY_STORE),
      fcm: unconfiguredFcm,
      apns: unconfiguredApns,
      clock: systemClock,
      rateLimiter: new DurableObjectRateLimiter(env.RATE_LIMITER),
      secretBox: env.PROVIDER_TOKEN_KEY
        ? await AesGcmSecretBox.create(env.PROVIDER_TOKEN_KEY)
        : unconfiguredSecretBox,
      events: consoleEvents,
      // Set by Cloudflare, which overwrites what a client sends.
      clientAddress: (request) => request.headers.get("CF-Connecting-IP"),
    });
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
