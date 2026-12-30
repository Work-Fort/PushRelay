import type { ClockPort, EpochMillis } from "../../core/index.js";
import {
  DependencyError,
  isAccessToken,
  parseJson,
  type GoogleClient,
} from "./google.js";
import { parseTime } from "./storage.js";

/** All that the broker ever asks for. */
const mintRequest = JSON.stringify({
  scope: ["https://www.googleapis.com/auth/firebase.messaging"],
  lifetime: "3600s",
});
const lifetimeMillis = 60 * 60 * 1000;
/** How far Google's clock may be ahead. */
const clockToleranceMillis = 60 * 1000;
/**
 * A cached token this close to its end is replaced. More than the 5 minutes at
 * which relays ask for the next one, so that they don't get the same again.
 */
const cacheMarginMillis = 10 * 60 * 1000;

export interface SenderToken {
  readonly accessToken: string;
  readonly expiresAt: EpochMillis;
  readonly turn: bigint;
}

/** Access tokens that can only send with FCM. Only ever kept in memory. */
export class SenderTokens {
  readonly #send: ReturnType<GoogleClient["api"]>;
  readonly #path: string;
  #cached: SenderToken | null = null;
  /** By turn, because a token of one turn is no use in another. */
  readonly #minting = new Map<bigint, Promise<SenderToken>>();

  constructor(
    google: GoogleClient,
    serviceAccount: string,
    private readonly clock: ClockPort,
  ) {
    this.#send = google.api("iam", "https://iamcredentials.googleapis.com");
    this.#path = `/v1/projects/-/serviceAccounts/${serviceAccount}:generateAccessToken`;
  }

  /** With one request to Google at a time for each turn, for all callers. */
  get(turn: bigint, { fresh }: { readonly fresh: boolean }): Promise<SenderToken> {
    // Nobody has the token of a request that is still running, so that one can't
    // be what FCM refused.
    const running = this.#minting.get(turn);
    if (running) return running;
    if (fresh && this.#cached?.turn === turn) this.#cached = null;
    const cached = this.#cached;
    if (
      cached?.turn === turn &&
      this.clock.now() < cached.expiresAt - cacheMarginMillis
    ) {
      return Promise.resolve(cached);
    }
    const minting = this.#mint(turn).finally(() => this.#minting.delete(turn));
    this.#minting.set(turn, minting);
    return minting;
  }

  async #mint(turn: bigint): Promise<SenderToken> {
    const now = this.clock.now();
    const { status, text } = await this.#send(this.#path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: mintRequest,
    });
    if (status !== 200) throw new DependencyError("iam", "status", status);
    const { accessToken, expireTime } = (parseJson("iam", text) ?? {}) as Record<
      string,
      unknown
    >;
    const end = parseTime(expireTime);
    if (
      !isAccessToken(accessToken) ||
      end === null ||
      end <= now ||
      end > this.clock.now() + lifetimeMillis + clockToleranceMillis
    ) {
      throw new DependencyError("iam", "bad_answer");
    }
    const token: SenderToken = {
      accessToken,
      expiresAt: Math.min(end, now + lifetimeMillis),
      turn,
    };
    if (!this.#cached || this.#cached.turn <= turn) this.#cached = token;
    return token;
  }
}
