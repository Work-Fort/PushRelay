import { ConfigurationError } from "../../core/index.js";
import {
  readFcmBrokerConfig,
  usesTokenBroker,
  type FcmBrokerConfig,
} from "../fcm/config.js";
import { readStandby } from "../standby.js";
import type { ClientAddressConfig } from "./client-address.js";
import { integer, required, type Environment } from "./environment.js";

export interface ServerConfig {
  /** The relay's public origin, for example "https://relay.example.com". */
  readonly origin: string;
  /** Fenced off by the operator, except for revocations. */
  readonly standby: boolean;
  readonly postgresUrl: string;
  /** The keyring that encrypts provider tokens at rest, as JSON. */
  readonly providerTokenKeys: string;
  /** Null if nothing can be sent with FCM. */
  readonly fcm:
    | {
        readonly mode: "service_account";
        readonly serviceAccount: string;
        readonly androidPackage: string;
      }
    | FcmBrokerConfig
    | null;
  /** Undefined for all interfaces. */
  readonly host: string | undefined;
  readonly port: number;
  readonly clientAddress: ClientAddressConfig;
  readonly keyRotationIntervalMillis: number;
  /** How long a shutdown waits for what is in progress. */
  readonly shutdownGraceMillis: number;
}

/** Reads and checks the environment. Errors name a variable, never its value. */
export function readServerConfig(env: Environment): ServerConfig {
  const header = env["CLIENT_IP_HEADER"] || null;
  if (header !== null && !/^[A-Za-z0-9-]+$/.test(header)) {
    throw new ConfigurationError("CLIENT_IP_HEADER is not a header name");
  }
  if (header === null && env["CLIENT_IP_TRUSTED_HOPS"]) {
    throw new ConfigurationError(
      "CLIENT_IP_TRUSTED_HOPS needs CLIENT_IP_HEADER",
    );
  }
  return {
    origin: required(env, "RELAY_ORIGIN"),
    standby: readStandby(env),
    postgresUrl: readPostgresUrl(env),
    providerTokenKeys: required(env, "PROVIDER_TOKEN_KEYS"),
    fcm: readFcm(env),
    host: env["HOST"] || undefined,
    port: integer(env, "PORT", 8080, 0, 65_535),
    clientAddress: {
      header,
      trustedHops: integer(env, "CLIENT_IP_TRUSTED_HOPS", 1, 1, 10),
    },
    keyRotationIntervalMillis:
      integer(env, "KEY_ROTATION_INTERVAL_SECONDS", 900, 1, 86_400) * 1000,
    shutdownGraceMillis:
      integer(env, "SHUTDOWN_GRACE_SECONDS", 25, 1, 600) * 1000,
  };
}

function readFcm(env: Environment): ServerConfig["fcm"] {
  if (usesTokenBroker(env)) return readFcmBrokerConfig(env);
  const serviceAccount = env["FCM_SERVICE_ACCOUNT"];
  const androidPackage = env["FCM_ANDROID_PACKAGE"];
  if (!serviceAccount !== !androidPackage) {
    throw new ConfigurationError(
      "FCM_SERVICE_ACCOUNT and FCM_ANDROID_PACKAGE need each other",
    );
  }
  return serviceAccount && androidPackage
    ? { mode: "service_account", serviceAccount, androidPackage }
    : null;
}

export const readPostgresUrl = (env: Environment): string =>
  required(env, "POSTGRES_URL");
