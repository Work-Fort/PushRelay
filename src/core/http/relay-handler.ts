import { RelayError } from "../domain/errors.js";
import type {
  ApnsProviderPort,
  ClockPort,
  EventPort,
  FcmProviderPort,
  RateLimiterPort,
  SecretBoxPort,
  StorePort,
} from "../ports/index.js";
import { jsonResponse } from "./responses.js";
import { createRouter, type RelayHandler, type Route } from "./router.js";

export interface RelayDeps {
  /**
   * The relay's public origin. It comes from configuration, never from the
   * request, because DPoP proofs are checked against it.
   */
  readonly origin: string;
  readonly store: StorePort;
  readonly fcm: FcmProviderPort;
  readonly apns: ApnsProviderPort;
  readonly clock: ClockPort;
  readonly rateLimiter: RateLimiterPort;
  readonly secretBox: SecretBoxPort;
  readonly events: EventPort;
}

/** The endpoints of workfort/pushrelay/v1/relay.proto. */
export const relayPaths = [
  "/v1/enrollments",
  "/v1/enrollments/complete",
  "/v1/token-rotations",
  "/v1/token-rotations/complete",
  "/v1/registrations",
  "/v1/registrations/revoke",
  "/v1/device/revoke",
  "/v1/wake",
] as const;

async function notImplemented(): Promise<Response> {
  throw new RelayError("not_implemented");
}

/** The whole relay as a function of a standard Request. */
export function createRelayHandler(deps: RelayDeps): RelayHandler {
  const routes: Route[] = [
    {
      method: "GET",
      path: "/healthz",
      anyOrigin: true,
      handle: async () => jsonResponse(200, '{"status":"ok"}'),
    },
    ...relayPaths.map(
      (path): Route => ({ method: "POST", path, handle: notImplemented }),
    ),
  ];
  return createRouter(routes, deps);
}
