/**
 * Stand-ins for ports that a deployment has no implementation or credentials
 * for. They fail instead of pretending, so nothing is silently unprotected.
 */
import {
  ConfigurationError,
  type ApnsProviderPort,
  type FcmProviderPort,
  type RateLimiterPort,
  type SecretBoxPort,
} from "../core/index.js";

function refuse(what: string): () => Promise<never> {
  return async () => {
    throw new ConfigurationError(`${what} is not configured`);
  };
}

export const unconfiguredFcm: FcmProviderPort = {
  provider: "fcm",
  send: refuse("FCM"),
};

export const unconfiguredApns: ApnsProviderPort = {
  provider: "apns",
  send: refuse("APNs"),
};

export const unconfiguredRateLimiter: RateLimiterPort = {
  take: refuse("rate limiter"),
};

export const unconfiguredSecretBox: SecretBoxPort = {
  seal: refuse("secret box"),
  open: refuse("secret box"),
};
