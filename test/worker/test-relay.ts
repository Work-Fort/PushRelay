import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import { DurableObjectRateLimiter } from "../../src/adapters/cloudflare/durable-object-rate-limiter.js";
import type { Env } from "../../src/adapters/cloudflare/worker.js";
import { handleTestRequest, type Settings } from "../support/relay-under-test.js";

export { KeyRotationObject } from "../../src/adapters/cloudflare/key-rotation-object.js";
export { RateLimiterObject } from "../../src/adapters/cloudflare/rate-limiter-object.js";
export { RelayStoreObject } from "../../src/adapters/cloudflare/relay-store-object.js";

/** Takes the settings in one header and returns what was pushed in another. */
export default {
  async fetch(request, env) {
    const settings = JSON.parse(
      request.headers.get("X-Test-Settings") ?? "",
    ) as Settings;
    const { response, sent } = await handleTestRequest(
      request,
      new URL(request.url).origin,
      settings,
      {
        store: new DurableObjectStore(env.RELAY_STORE),
        rateLimiter: new DurableObjectRateLimiter(env.RATE_LIMITER),
      },
    );
    response.headers.set("X-Test-Sent", JSON.stringify(sent));
    return response;
  },
} satisfies ExportedHandler<Env>;
