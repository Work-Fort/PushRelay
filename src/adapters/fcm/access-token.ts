import {
  ConfigurationError,
  createFixedOriginFetch,
  type ClockPort,
  type EpochMillis,
  type Fetch,
} from "../../core/index.js";
import { readAnswer, type Answer } from "./answer.js";
import type { FcmSigner } from "./signer.js";
import { tokenMarginMillis } from "./token-source.js";

const tokenOrigin = "https://oauth2.googleapis.com";
const scope = "https://www.googleapis.com/auth/firebase.messaging";
const assertionSeconds = 60 * 60;

export type AccessTokenResult =
  | {
      readonly kind: "token";
      readonly accessToken: string;
      /** It was asked for because FCM had refused the one before. */
      readonly replacesRefused?: boolean;
    }
  /** With what Google answered. */
  | { readonly kind: "failed"; readonly answer: Answer }
  | { readonly kind: "unavailable"; readonly retryAfterSeconds?: number };

/** Where FcmSender gets its access tokens. */
export interface FcmAccessTokens {
  /** The Firebase project that is sent to. */
  readonly projectId: string;
  /** Each request that it makes ends after `timeoutMillis`. */
  get(timeoutMillis: number): Promise<AccessTokenResult>;
  /** Forgets a token that was refused, unless there is a newer one. */
  forget(accessToken: string): void;
}

/** Gets OAuth 2.0 access tokens for FCM with a signed JWT (RFC 7523). */
export class AccessTokens implements FcmAccessTokens {
  readonly #fetch: ReturnType<typeof createFixedOriginFetch>;
  /**
   * Only finished results. Concurrent calls may each get a token: in Workers a
   * request can't wait for the I/O of another one.
   */
  #cached: { readonly accessToken: string; readonly until: EpochMillis } | null =
    null;

  constructor(
    private readonly signer: FcmSigner,
    private readonly clock: ClockPort,
    fetch: Fetch,
  ) {
    this.#fetch = createFixedOriginFetch(tokenOrigin, fetch);
  }

  get projectId(): string {
    return this.signer.projectId;
  }

  async get(timeoutMillis: number): Promise<AccessTokenResult> {
    if (this.#cached && this.clock.now() < this.#cached.until) {
      return { kind: "token", accessToken: this.#cached.accessToken };
    }
    const assertion = await this.#sign(AbortSignal.timeout(timeoutMillis));
    if (assertion === null) return { kind: "failed", answer: null };
    const now = this.clock.now();
    const answer = await readAnswer(() =>
      this.#fetch("/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }),
        signal: AbortSignal.timeout(timeoutMillis),
      }),
    );
    if (answer?.status !== 200) return { kind: "failed", answer };
    const { access_token: accessToken, expires_in: expiresIn } = (answer.json ??
      {}) as Record<string, unknown>;
    if (typeof accessToken !== "string" || typeof expiresIn !== "number") {
      return { kind: "failed", answer: null };
    }
    this.#cached = {
      accessToken,
      until: now + expiresIn * 1000 - tokenMarginMillis,
    };
    return { kind: "token", accessToken };
  }

  forget(accessToken: string): void {
    if (this.#cached?.accessToken === accessToken) this.#cached = null;
  }

  /** Null if the signer has an outage. */
  async #sign(signal: AbortSignal): Promise<string | null> {
    const issuedAt = Math.floor(this.clock.now() / 1000);
    try {
      return await this.signer.sign(
        {
          iss: this.signer.clientEmail,
          scope,
          aud: `${tokenOrigin}/token`,
          iat: issuedAt,
          exp: issuedAt + assertionSeconds,
        },
        signal,
      );
    } catch (error) {
      if (error instanceof ConfigurationError) throw error;
      return null;
    }
  }
}
