import type { ClockPort, EventPort } from "../../core/index.js";
import type { TokenBroker } from "./token-broker.js";
import {
  requestTimeoutMillis,
  staleAt,
  type TokenGrant,
  type TokenResult,
  type TokenSource,
} from "./token-source.js";

/** How soon the broker is asked again after an answer that was no use. */
const pauseMillis = 1000;
const maxPauseMillis = 60 * 1000;

/**
 * The one place of a deployment that asks the token broker, with one request at a
 * time however many callers wait. Everything is in memory only. Needs a runtime
 * in which callers may wait for each other's I/O: a Node.js process or a Durable
 * Object, but not a Worker.
 */
export class TokenCoordinator implements TokenSource {
  #grant: TokenGrant | null = null;
  /** The last token that FCM refused. */
  #refused: string | null = null;
  /** Whether the next request has to say so. */
  #force = false;
  #latestTurn = 0n;
  #running: Promise<TokenResult> | null = null;
  /** What to answer without asking, until then. */
  #pause: {
    readonly result: TokenResult;
    readonly until: number;
    /** What the broker asked for, which may be longer. */
    readonly retryAt?: number;
  } | null = null;

  constructor(
    private readonly broker: Pick<TokenBroker, "request">,
    private readonly clock: ClockPort,
    private readonly events: EventPort,
  ) {}

  async get({
    refusedToken,
  }: {
    readonly refusedToken?: string;
  }): Promise<TokenResult> {
    if (
      refusedToken !== undefined &&
      refusedToken !== this.#refused &&
      !this.#isNewer(refusedToken)
    ) {
      this.#refused = refusedToken;
      this.#force = true;
    }
    const cached = this.#cached();
    if (cached) return cached;
    if (this.#running) {
      const result = await this.#running;
      if (
        result.kind === "unavailable" ||
        result.grant.accessToken !== refusedToken
      ) {
        return result;
      }
      // That request began before FCM's refusal was known.
      return this.#cached() ?? this.#running ?? this.#refresh();
    }
    return this.#refresh();
  }

  /** Whether another token than the refused one is there already. */
  #isNewer(refusedToken: string): boolean {
    return this.#grant !== null && this.#grant.accessToken !== refusedToken;
  }

  #cached(): TokenResult | null {
    const grant = this.#grant;
    return grant &&
      this.clock.now() < staleAt(grant) &&
      grant.accessToken !== this.#refused
      ? { kind: "granted", grant }
      : null;
  }

  /** Never awaits before it sets `#running`. */
  #refresh(): Promise<TokenResult> {
    const now = this.clock.now();
    if (this.#pause && now < this.#pause.until) {
      const { result, retryAt } = this.#pause;
      return Promise.resolve(
        result.kind === "unavailable" && retryAt !== undefined
          ? { ...result, retryAfterSeconds: Math.ceil((retryAt - now) / 1000) }
          : result,
      );
    }
    this.#running = this.#ask().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #ask(): Promise<TokenResult> {
    let forced = this.#force;
    let result = await this.#request(forced);
    if (!forced && result.kind === "unavailable" && result.reason === "same_token") {
      forced = true;
      result = await this.#request(forced);
    }
    const now = this.clock.now();
    if (result.kind === "unavailable") {
      this.events.report({ type: "token_broker_failed", reason: result.reason });
      // Not after "slow down": then another caller made the broker get a new
      // token already, which a usual request returns.
      this.#force ||= forced && result.reason !== "slow_down";
      const wait = (result.retryAfterSeconds ?? 0) * 1000;
      this.#pause = {
        result,
        until: now + Math.min(Math.max(wait, pauseMillis), maxPauseMillis),
        ...(wait > 0 ? { retryAt: now + wait } : {}),
      };
      return result;
    }
    const { grant } = result;
    this.#grant = grant;
    this.#latestTurn = grant.turn;
    // Already stale if the broker had nothing better.
    this.#pause =
      now < staleAt(grant) ? null : { result, until: now + pauseMillis };
    return result;
  }

  async #request(refreshRejected: boolean): Promise<TokenResult> {
    const refused = this.#refused;
    this.#force = false;
    // Not AbortSignal.timeout, whose timer would keep a Durable Object awake, and
    // billed, long after the answer.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), requestTimeoutMillis);
    const answer = await this.broker
      .request({ refreshRejected }, timeout.signal)
      .finally(() => clearTimeout(timer));
    if (answer.kind === "unavailable") return answer;
    if (answer.grant.turn < this.#latestTurn) {
      return { kind: "unavailable", reason: "older_turn" };
    }
    if (answer.grant.accessToken === refused) {
      return { kind: "unavailable", reason: "same_token" };
    }
    return answer;
  }
}
