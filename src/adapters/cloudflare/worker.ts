import { createRelayHandler, type EventPort } from "../../core/index.js";
import { systemClock } from "../system-clock.js";
import {
  unconfiguredApns,
  unconfiguredFcm,
  unconfiguredRateLimiter,
  unconfiguredSecretBox,
} from "../unconfigured.js";
import { AesGcmSecretBox } from "../webcrypto/aes-gcm-secret-box.js";
import { DurableObjectStore } from "./durable-object-store.js";
import type { RelayStoreObject } from "./relay-store-object.js";

export { RelayStoreObject } from "./relay-store-object.js";

export interface Env {
  /** The relay's public origin, for example "https://relay.example.com". */
  readonly RELAY_ORIGIN: string;
  readonly RELAY_STORE: DurableObjectNamespace<RelayStoreObject>;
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
      rateLimiter: unconfiguredRateLimiter,
      secretBox: env.PROVIDER_TOKEN_KEY
        ? await AesGcmSecretBox.create(env.PROVIDER_TOKEN_KEY)
        : unconfiguredSecretBox,
      events: consoleEvents,
    });
    return handle(request);
  },
} satisfies ExportedHandler<Env>;
