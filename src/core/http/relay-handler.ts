import type { JsonValue } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import {
  BeginEnrollmentRequestSchema,
  BeginEnrollmentResponseSchema,
  BeginTokenRotationRequestSchema,
  BeginTokenRotationResponseSchema,
  CompleteEnrollmentRequestSchema,
  CompleteEnrollmentResponseSchema,
  CompleteTokenRotationRequestSchema,
  CompleteTokenRotationResponseSchema,
  CreateRegistrationRequestSchema,
  CreateRegistrationResponseSchema,
  PushProvider,
  RevokeDeviceRequestSchema,
  RevokeRegistrationRequestSchema,
  WakeRequestSchema,
  WakeUrgency,
} from "@workfort/proto";
import { PermissionExpiredError, RelayError } from "../domain/errors.js";
import type { Provider } from "../domain/models.js";
import type {
  ApnsProviderPort,
  ClockPort,
  EventPort,
  FcmProviderPort,
  PermissionPort,
  RateLimiterPort,
  SecretBoxPort,
  StorePort,
} from "../ports/index.js";
import {
  authenticateDevice,
  beginEnrollment,
  beginRotation,
  completeEnrollment,
  completeRotation,
  createRegistration,
  type AuthenticatedDevice,
} from "../service/devices.js";
import { addressKey, Limits, type Quotas } from "../service/limits.js";
import type { ServiceDeps } from "../service/pending.js";
import { authorizeWake, wake } from "../service/wake.js";
import { readBody, readCredential } from "./request.js";
import { emptyResponse, jsonResponse, messageResponse } from "./responses.js";
import {
  createRouter,
  type RelayHandler,
  type Route,
  type RouterOptions,
} from "./router.js";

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
  /**
   * Needed for every wake, if only one of several deployments may be active. Null
   * for a relay that is always the only one. Nothing else asks for it, so that its
   * source can fail without keeping anyone from revoking.
   */
  readonly permission: PermissionPort | null;
  /**
   * The operator has fenced off this deployment, such as for a move to another
   * one: it only revokes, and answers everything else with "retry".
   */
  readonly standby?: boolean;
  /**
   * The client's IP address, from a source that the client can't choose. Null if
   * it isn't known; all such requests share one quota.
   */
  readonly clientAddress: (request: Request) => string | null;
  /** Replaces some of `defaultQuotas`. */
  readonly quotas?: Partial<Quotas>;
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

type RelayPath = (typeof relayPaths)[number];

const wakePath = "/v1/wake" satisfies RelayPath;

/** Go on in standby: nobody may be kept from revoking. */
const revocationPaths: ReadonlySet<RelayPath> = new Set([
  "/v1/registrations/revoke",
  "/v1/device/revoke",
]);

function toProvider(provider: PushProvider): Provider {
  switch (provider) {
    case PushProvider.FCM:
      return "fcm";
    case PushProvider.APNS:
      return "apns";
    default:
      throw new RelayError("invalid_request");
  }
}

/** The key as it was sent, because a private part isn't in the message. */
function senderKeyOf(json: Readonly<Record<string, JsonValue>>): JsonValue {
  const { sender_public_key_jwk: snake, senderPublicKeyJwk: camel } = json;
  if (snake !== undefined && camel !== undefined) {
    throw new RelayError("invalid_request");
  }
  return snake ?? camel ?? null;
}

function idempotencyKeyOf(request: Request): string {
  const key = request.headers.get("Idempotency-Key") ?? "";
  if (!/^[\x21-\x7e]{1,255}$/.test(key)) throw new RelayError("invalid_request");
  return key;
}

/** The whole relay as a function of a standard Request. */
export function createRelayHandler(deps: RelayDeps): RelayHandler {
  const limits = new Limits(deps.rateLimiter, deps.quotas);
  const services: ServiceDeps = {
    store: deps.store,
    fcm: deps.fcm,
    apns: deps.apns,
    clock: deps.clock,
    secretBox: deps.secretBox,
    limits,
  };

  /**
   * Runs `work` only with a permission to act, whose end the store checks again
   * as it saves. Nothing is confirmed after its end either.
   */
  const permitted = async (
    work: (services: ServiceDeps) => Promise<Response>,
  ): Promise<Response> => {
    if (!deps.permission) return work(services);
    const permission = await deps.permission.acquire();
    const hasEnded = () => deps.clock.now() >= permission.expiresAt;
    if (hasEnded()) throw RelayError.providerUnavailable();
    let response: Response;
    try {
      response = await work({
        ...services,
        store: { forShard: (shard) => deps.store.forShard(shard, permission) },
      });
    } catch (error) {
      // An answer such as "revoked" would come from state that may be outdated.
      const outdated = error instanceof RelayError && hasEnded();
      throw outdated || error instanceof PermissionExpiredError
        ? RelayError.providerUnavailable()
        : error;
    }
    if (hasEnded()) throw RelayError.providerUnavailable();
    return response;
  };

  /** A route that anyone may call. */
  const open =
    (
      handle: (request: Request, services: ServiceDeps) => Promise<Response>,
    ): RelayHandler =>
    async (request) => {
      await limits.take([
        "manage-address",
        addressKey(deps.clientAddress(request)),
      ]);
      return handle(request, services);
    };

  /** A route for the holder of a device credential. */
  const managed = (
    handle: (
      request: Request,
      device: AuthenticatedDevice,
      services: ServiceDeps,
    ) => Promise<Response>,
  ): RelayHandler =>
    open(async (request, services) =>
      handle(
        request,
        await authenticateDevice(services, readCredential(request, "Bearer")),
        services,
      ),
    );

  const handlers: Record<RelayPath, RelayHandler> = {
    "/v1/enrollments": open(async (request, services) => {
      const { message } = await readBody(request, BeginEnrollmentRequestSchema);
      const { pendingHandle, expiresAt } = await beginEnrollment(services, {
        provider: toProvider(message.provider),
        providerToken: message.providerToken,
        address: deps.clientAddress(request),
      });
      return messageResponse(200, BeginEnrollmentResponseSchema, {
        pendingHandle,
        expiresAt: timestampFromMs(expiresAt),
      });
    }),

    "/v1/enrollments/complete": open(async (request, services) => {
      const { message } = await readBody(
        request,
        CompleteEnrollmentRequestSchema,
      );
      return messageResponse(
        200,
        CompleteEnrollmentResponseSchema,
        await completeEnrollment(services, message),
      );
    }),

    "/v1/token-rotations": managed(async (request, device, services) => {
      const { message } = await readBody(
        request,
        BeginTokenRotationRequestSchema,
      );
      const { pendingHandle, expiresAt } = await beginRotation(
        services,
        device,
        {
          providerToken: message.providerToken,
          address: deps.clientAddress(request),
        },
      );
      return messageResponse(200, BeginTokenRotationResponseSchema, {
        pendingHandle,
        expiresAt: timestampFromMs(expiresAt),
      });
    }),

    "/v1/token-rotations/complete": managed(async (request, device, services) => {
      const { message } = await readBody(
        request,
        CompleteTokenRotationRequestSchema,
      );
      return messageResponse(200, CompleteTokenRotationResponseSchema, {
        providerGeneration: await completeRotation(services, device, message),
      });
    }),

    "/v1/registrations": managed(async (request, device, services) => {
      const { message, json } = await readBody(
        request,
        CreateRegistrationRequestSchema,
      );
      const { expiresAt, ...registration } = await createRegistration(
        services,
        device,
        {
          senderPublicKeyJwk: senderKeyOf(json),
          ttlSeconds: message.ttlSeconds,
        },
      );
      return messageResponse(201, CreateRegistrationResponseSchema, {
        ...registration,
        expiresAt: timestampFromMs(expiresAt),
      });
    }),

    "/v1/registrations/revoke": managed(async (request, device) => {
      const { message } = await readBody(
        request,
        RevokeRegistrationRequestSchema,
      );
      if (!message.registrationId) throw new RelayError("invalid_request");
      await device.store.revokeRegistration(
        device.deviceId,
        message.registrationId,
      );
      return emptyResponse(204);
    }),

    "/v1/device/revoke": managed(async (request, device) => {
      await readBody(request, RevokeDeviceRequestSchema);
      await device.store.revokeDevice(device.deviceId);
      return emptyResponse(204);
    }),

    [wakePath]: async (request) => {
      await limits.take([
        "wake-address",
        addressKey(deps.clientAddress(request)),
      ]);
      // Before the credential: a relay that isn't active may not know a valid one,
      // and has to say "retry".
      return permitted(async (services) => {
        const authorized = await authorizeWake(services.store, {
          wakeToken: readCredential(request, "DPoP"),
          proof: request.headers.get("DPoP"),
          url: deps.origin + wakePath,
          now: deps.clock.now(),
        });
        const idempotencyKey = idempotencyKeyOf(request);
        const { message } = await readBody(request, WakeRequestSchema);
        const outcome = await wake(services, authorized, {
          idempotencyKey,
          high: message.urgency === WakeUrgency.HIGH,
        });
        return emptyResponse(outcome === "duplicate" ? 200 : 202);
      });
    },
  };

  const inStandby: RelayHandler = async () => {
    throw RelayError.providerUnavailable();
  };
  return createRelayRouter(
    (path) =>
      deps.standby && !revocationPaths.has(path) ? inStandby : handlers[path],
    deps,
  );
}

/**
 * Stands in for a relay whose configuration is wrong: every API request fails
 * with `error`, of which only the name is reported.
 */
export function createMisconfiguredHandler(
  error: unknown,
  options: RouterOptions,
): RelayHandler {
  const refuse: RelayHandler = async () => {
    throw error;
  };
  return createRelayRouter(() => refuse, options);
}

function createRelayRouter(
  handlerOf: (path: RelayPath) => RelayHandler,
  options: RouterOptions,
): RelayHandler {
  const routes: Route[] = [
    {
      method: "GET",
      path: "/healthz",
      anyOrigin: true,
      handle: async () => jsonResponse(200, '{"status":"ok"}'),
    },
    ...relayPaths.map(
      (path): Route => ({ method: "POST", path, handle: handlerOf(path) }),
    ),
  ];
  return createRouter(routes, options);
}
