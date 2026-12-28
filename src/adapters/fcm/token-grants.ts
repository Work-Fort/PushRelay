import {
  RelayError,
  type ClockPort,
  type Permission,
  type PermissionPort,
} from "../../core/index.js";
import type { AccessTokenResult, FcmAccessTokens } from "./access-token.js";
import {
  requestTimeoutMillis,
  staleAt,
  tokenMarginMillis,
  type TokenGrant,
  type TokenResult,
  type TokenSource,
} from "./token-source.js";

/**
 * The current grant of the token broker, for all requests of one process or
 * Worker isolate. Holds finished results only: in Workers a request can't wait
 * for the I/O of another one, so sharing a request is up to the coordinator.
 */
export class TokenGrants implements PermissionPort, FcmAccessTokens {
  #grant: TokenGrant | null = null;
  /** The last token that FCM refused. */
  #refused: string | null = null;

  constructor(
    /** The Firebase project that the broker's tokens are for. */
    readonly projectId: string,
    private readonly source: TokenSource,
    private readonly clock: ClockPort,
  ) {}

  async acquire(): Promise<Permission> {
    let failed: TokenResult | null = null;
    if (!this.#grant || this.clock.now() >= staleAt(this.#grant)) {
      const result = await this.#load(requestTimeoutMillis);
      if (result.kind === "unavailable") failed = result;
    }
    // Also after a failure, because a permission counts until its end.
    const expiresAt = this.#grant?.permissionExpiresAt ?? 0;
    if (this.clock.now() < expiresAt) return { expiresAt };
    throw RelayError.providerUnavailable(
      failed?.kind === "unavailable" ? failed.retryAfterSeconds : undefined,
    );
  }

  async get(timeoutMillis: number): Promise<AccessTokenResult> {
    const cached = this.#usable();
    if (cached) return cached;
    const replacesRefused =
      this.#refused !== null && this.#grant?.accessToken === this.#refused;
    const result = await this.#load(timeoutMillis);
    if (result.kind === "unavailable") {
      const { retryAfterSeconds } = result;
      return {
        kind: "unavailable",
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      };
    }
    const token = this.#usable();
    return token
      ? { ...token, replacesRefused }
      : { kind: "unavailable" };
  }

  forget(accessToken: string): void {
    if (this.#grant?.accessToken === accessToken) this.#refused = accessToken;
  }

  #usable(): { kind: "token"; accessToken: string } | null {
    const grant = this.#grant;
    return grant &&
      this.clock.now() < grant.expiresAt - tokenMarginMillis &&
      this.clock.now() < grant.permissionExpiresAt &&
      grant.accessToken !== this.#refused
      ? { kind: "token", accessToken: grant.accessToken }
      : null;
  }

  async #load(timeoutMillis: number): Promise<TokenResult> {
    const refusedToken = this.#refused;
    const result = await within(
      timeoutMillis,
      this.source.get(
        refusedToken !== null && this.#grant?.accessToken === refusedToken
          ? { refusedToken }
          : {},
      ),
    );
    if (result.kind === "unavailable") return result;
    const { grant } = result;
    // Another request may have got a grant of a later turn meanwhile.
    if (this.#grant && grant.turn < this.#grant.turn) {
      return { kind: "unavailable", reason: "older_turn" };
    }
    if (grant.accessToken !== this.#refused) this.#grant = grant;
    return result;
  }
}

/** Failures of the way to the source count as an outage, like its own. */
async function within(
  millis: number,
  work: Promise<TokenResult>,
): Promise<TokenResult> {
  const unreachable = { kind: "unavailable", reason: "unreachable" } as const;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TokenResult>((resolve) => {
    timer = setTimeout(() => resolve(unreachable), millis);
  });
  try {
    return await Promise.race([work, timeout]);
  } catch {
    return unreachable;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
