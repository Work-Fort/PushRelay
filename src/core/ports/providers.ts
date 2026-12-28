import type { Provider } from "../domain/models.js";

/**
 * The whole content of a push: a ChallengeEnvelope or a WakeEnvelope of
 * relay.proto. Nothing else can be sent to a device.
 */
export type PushPayload =
  | { readonly v: 1; readonly challenge: string }
  | { readonly v: 1; readonly route: string };

export interface PushMessage {
  /** The opened provider token. Never log it. */
  readonly providerToken: string;
  readonly payload: PushPayload;
  readonly urgency: "normal" | "high";
}

export type PushResult =
  | { readonly kind: "accepted" }
  /**
   * The provider said definitively that this token is dead (FCM UNREGISTERED,
   * APNs 410 Unregistered). Nothing else may be reported as this.
   */
  | { readonly kind: "unregistered" }
  /**
   * The provider doesn't take this token from this relay, for example because it
   * is malformed or of another app. That doesn't prove that it is dead.
   */
  | { readonly kind: "rejected" }
  /** Temporary: throttled, unreachable or a provider error. */
  | { readonly kind: "unavailable"; readonly retryAfterSeconds?: number }
  /** The relay's own problem, such as refused credentials. */
  | { readonly kind: "misconfigured" };

interface PushProviderPort<P extends Provider> {
  /** Keeps the two providers from being swapped. */
  readonly provider: P;
  send(message: PushMessage): Promise<PushResult>;
}

export type FcmProviderPort = PushProviderPort<"fcm">;
export type ApnsProviderPort = PushProviderPort<"apns">;
