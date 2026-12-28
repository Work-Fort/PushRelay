import type { EpochMillis, TokenBrokerFailure } from "../../core/index.js";

/** What the token broker hands out. Only ever kept in memory. */
export interface TokenGrant {
  readonly accessToken: string;
  readonly expiresAt: EpochMillis;
  /** Goes up each time another deployment becomes the active one. */
  readonly turn: bigint;
  /** Until then this deployment may change its state. Never after `expiresAt`. */
  readonly permissionExpiresAt: EpochMillis;
}

export type TokenResult =
  | { readonly kind: "granted"; readonly grant: TokenGrant }
  | {
      readonly kind: "unavailable";
      readonly reason: TokenBrokerFailure;
      readonly retryAfterSeconds?: number;
    };

/** Where the runtimes get grants: a TokenCoordinator, or a way to reach one. */
export interface TokenSource {
  get(request: {
    /** An access token that FCM refused, to get another one. */
    readonly refusedToken?: string;
  }): Promise<TokenResult>;
}

/** A token this close to its end isn't used any more. */
export const tokenMarginMillis = 5 * 60 * 1000;

/** From then on a new grant is wanted, although the permission may last longer. */
export const staleAt = (grant: TokenGrant): EpochMillis =>
  Math.min(grant.expiresAt - tokenMarginMillis, grant.permissionExpiresAt);

/** The timeout of one request, to the broker, the coordinator or Google. */
export const requestTimeoutMillis = 9 * 1000;
