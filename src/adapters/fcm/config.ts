import { ConfigurationError } from "../../core/index.js";
import {
  parseTokenBrokerConfig,
  type TokenBrokerConfig,
} from "./token-broker.js";

/** Settings of the token broker. Any of them asks for that mode. */
const brokerSettings = [
  "FCM_TOKEN_BROKER_ORIGIN",
  "FCM_TOKEN_BROKER_ENVIRONMENT",
  "FCM_TOKEN_BROKER_KEYS",
  "FCM_PROJECT_ID",
] as const;

export type FcmSettings = {
  readonly [
    Name in
      | (typeof brokerSettings)[number]
      | "FCM_SERVICE_ACCOUNT"
      | "FCM_ANDROID_PACKAGE"
  ]?: string | undefined;
};

export interface FcmBrokerConfig {
  readonly mode: "token_broker";
  readonly projectId: string;
  readonly androidPackage: string;
  readonly broker: TokenBrokerConfig;
}

export const usesTokenBroker = (settings: FcmSettings): boolean =>
  brokerSettings.some((name) => settings[name]);

/**
 * Reads the settings of the token broker. Throws a ConfigurationError if one is
 * missing or malformed, or if there is a service account too: the relay has one
 * way to get tokens and never falls back to another.
 */
export function readFcmBrokerConfig(settings: FcmSettings): FcmBrokerConfig {
  if (settings.FCM_SERVICE_ACCOUNT) {
    throw new ConfigurationError(
      "FCM_SERVICE_ACCOUNT and the token broker exclude each other",
    );
  }
  const required = (name: keyof FcmSettings): string => {
    const value = settings[name];
    if (!value) throw new ConfigurationError(`${name} is not set`);
    return value;
  };
  const projectId = required("FCM_PROJECT_ID");
  checkProjectId(projectId);
  return {
    mode: "token_broker",
    projectId,
    androidPackage: required("FCM_ANDROID_PACKAGE"),
    broker: parseTokenBrokerConfig({
      origin: required("FCM_TOKEN_BROKER_ORIGIN"),
      environment: required("FCM_TOKEN_BROKER_ENVIRONMENT"),
      keys: required("FCM_TOKEN_BROKER_KEYS"),
    }),
  };
}

/** It becomes part of a path. */
export function checkProjectId(projectId: string): void {
  if (!/^[a-z][a-z0-9-]*$/.test(projectId)) {
    throw new ConfigurationError("FCM has a malformed project ID");
  }
}
