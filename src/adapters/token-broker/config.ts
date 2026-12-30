import { ConfigurationError } from "../../core/index.js";
import {
  isLabel,
  isObject,
  readCallerKeys,
  type CallerKeyBytes,
} from "../fcm/token-protocol.js";
import { integer, required, type Environment } from "../node/environment.js";

/** In place of a side: nobody may act. */
export const nobody = "neither";

export interface Caller {
  /** The deployment that has this key, such as "worker". */
  readonly side: string;
  readonly key: CallerKeyBytes;
}

export interface BrokerConfig {
  /** Part of what callers sign, such as "production". */
  readonly environment: string;
  /** By key ID. */
  readonly callers: ReadonlyMap<string, Caller>;
  /** The only service account that tokens are made for. */
  readonly senderServiceAccount: string;
  /** Remembers used nonces and forced refreshes. */
  readonly nonceBucket: string;
  readonly stateBucket: string;
  readonly stateObject: string;
  /** Undefined for all interfaces. */
  readonly host: string | undefined;
  readonly port: number;
  /** How long a shutdown waits for what is in progress. */
  readonly shutdownGraceMillis: number;
  readonly maxConcurrent: number;
}

/** Reads and checks the environment. Errors name a variable, never its value. */
export function readBrokerConfig(env: Environment): BrokerConfig {
  const matching = (name: string, value: string, valid: boolean): string => {
    if (!valid) throw new ConfigurationError(`${name} is malformed`);
    return value;
  };
  const bucket = (name: string) => {
    const value = required(env, name);
    return matching(
      name,
      value,
      /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(value) &&
        !value.includes(".."),
    );
  };
  const environment = required(env, "TOKEN_BROKER_ENVIRONMENT");
  const sender = required(env, "TOKEN_BROKER_FCM_SENDER_SA");
  const stateObject = env["TOKEN_BROKER_STATE_OBJECT"] || "active-side.json";
  return {
    environment: matching(
      "TOKEN_BROKER_ENVIRONMENT",
      environment,
      isLabel(environment),
    ),
    callers: parseCallers(required(env, "TOKEN_BROKER_CALLER_KEYS")),
    senderServiceAccount: matching(
      "TOKEN_BROKER_FCM_SENDER_SA",
      sender,
      /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.test(
        sender,
      ),
    ),
    nonceBucket: bucket("TOKEN_BROKER_NONCE_BUCKET"),
    stateBucket: bucket("TOKEN_BROKER_STATE_BUCKET"),
    stateObject: matching(
      "TOKEN_BROKER_STATE_OBJECT",
      stateObject,
      /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(stateObject),
    ),
    host: env["HOST"] || undefined,
    port: integer(env, "PORT", 8080, 0, 65_535),
    shutdownGraceMillis:
      integer(env, "SHUTDOWN_GRACE_SECONDS", 15, 1, 600) * 1000,
    maxConcurrent: integer(env, "TOKEN_BROKER_MAX_CONCURRENT", 32, 1, 1000),
  };
}

/** Reads {"<side>":{"<key ID>":"<key>", ...}, ...}. */
function parseCallers(json: string): Map<string, Caller> {
  const refuse = (problem: string) =>
    new ConfigurationError(`TOKEN_BROKER_CALLER_KEYS ${problem}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw refuse("is not JSON");
  }
  if (!isObject(parsed)) throw refuse("is not an object");
  const callers = new Map<string, Caller>();
  const keysSeen = new Set<string>();
  for (const [side, keyring] of Object.entries(parsed)) {
    if (!isLabel(side) || side === nobody) throw refuse("has a bad side name");
    if (!isObject(keyring)) throw refuse("has a side without keys");
    for (const [kid, key] of readCallerKeys(keyring, refuse)) {
      if (callers.has(kid)) throw refuse("has a key ID twice");
      // With the same key, one side could sign as the other.
      if (keysSeen.has(key.toString())) throw refuse("has a key twice");
      keysSeen.add(key.toString());
      callers.set(kid, { side, key });
    }
  }
  if (callers.size === 0) throw refuse("has no side");
  return callers;
}
