import { fromJsonString } from "@bufbuild/protobuf";
import type { ClockPort, Fetch } from "../../core/index.js";
import { TokenRequestSchema } from "../../gen/workfort/pushrelay/token/v1/token_pb.js";
import { within } from "../node/within.js";
import { CallerAuthenticator, type AuthenticatedCaller } from "./caller-auth.js";
import type { BrokerConfig } from "./config.js";
import type { BrokerEvent, Refusal, ReportEvent } from "./events.js";
import { DependencyError, GoogleClient } from "./google.js";
import { SenderTokens, type SenderToken } from "./sender-tokens.js";
import { ActiveSideRecord, OnceStore, type ActiveSide } from "./storage.js";

/** The window for a request's time, in seconds. */
const maxAgeSeconds = 60;
const maxAheadSeconds = 5;
/** Less than the 9 seconds that a relay waits. */
const deadlineMillis = 8000;

export type TokenOutcome =
  | { readonly kind: "granted"; readonly token: SenderToken }
  | {
      readonly kind: "refused";
      readonly code: Refusal;
      readonly retryAfterSeconds?: number;
    };

export interface TokenServiceDeps {
  readonly clock: ClockPort;
  readonly fetch: Fetch;
  readonly report: ReportEvent;
}

type Refused = Extract<TokenOutcome, { kind: "refused" }>;

const refused = (code: Refusal, retryAfterSeconds?: number): Refused => ({
  kind: "refused",
  code,
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
});

/** Decides who gets an access token. Whatever isn't certain is a refusal. */
export class TokenService {
  readonly #authenticator: CallerAuthenticator;
  readonly #once: OnceStore;
  readonly #activeSide: ActiveSideRecord;
  readonly #tokens: SenderTokens;
  #running = 0;

  constructor(
    private readonly config: BrokerConfig,
    private readonly deps: TokenServiceDeps,
  ) {
    const google = new GoogleClient(deps.clock, deps.fetch);
    this.#authenticator = new CallerAuthenticator(config);
    this.#once = new OnceStore(google, config.nonceBucket);
    this.#activeSide = new ActiveSideRecord(
      google,
      { bucket: config.stateBucket, object: config.stateObject },
      new Set([...config.callers.values()].map(({ side }) => side)),
    );
    this.#tokens = new SenderTokens(
      google,
      config.senderServiceAccount,
      deps.clock,
    );
  }

  /** Answers what can't be a token request at all. */
  refuseUnknown(): TokenOutcome {
    return this.#refuse(refused("not_authenticated"));
  }

  async request(
    authorization: string,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<TokenOutcome> {
    const caller = await this.#authenticator.authenticate(authorization, body);
    if (!caller) return this.refuseUnknown();
    const age = Math.floor(this.deps.clock.now() / 1000) - caller.time;
    if (age > maxAgeSeconds || age < -maxAheadSeconds) {
      return this.#refuse(refused("too_old"), caller);
    }
    const refreshRejected = readRequest(body);
    if (refreshRejected === null) {
      return this.#refuse(refused("not_authenticated"), caller);
    }
    // Only now, so that nobody without a key can use up the places.
    if (this.#running >= this.config.maxConcurrent) {
      return this.#refuse(refused("slow_down", 1), caller);
    }
    this.#running += 1;
    // Its place is free when it has ended, which may be after the deadline.
    const work = this.#grant(caller, refreshRejected).finally(() => {
      this.#running -= 1;
    });
    try {
      const outcome = await within(deadlineMillis, work, null);
      if (outcome === null) {
        return this.#refuse(refused("unavailable"), caller, {
          problem: "deadline",
        });
      }
      if (outcome.kind === "refused") return this.#refuse(outcome, caller);
      this.deps.report({
        type: "token_granted",
        side: caller.side,
        kid: caller.kid,
        turn: String(outcome.token.turn),
        refreshRejected,
      });
      return outcome;
    } catch (error) {
      if (!(error instanceof DependencyError)) throw error;
      const { dependency, problem, status } = error;
      return this.#refuse(refused("unavailable"), caller, {
        dependency,
        problem,
        ...(status === undefined ? {} : { status }),
      });
    }
  }

  async #grant(
    { side, nonce }: AuthenticatedCaller,
    refreshRejected: boolean,
  ): Promise<TokenOutcome> {
    const { clock } = this.deps;
    if (!(await this.#once.claim(`nonces/${nonce}`))) {
      return refused("already_used");
    }
    const before = await this.#activeSide.read();
    if (!this.#mayAct(side, before)) return refused("not_active");
    // After that check, so that an inactive side can't use up the only one.
    if (refreshRejected) {
      const now = clock.now();
      const minute = Math.floor(now / 60_000);
      if (!(await this.#once.claim(`forced-refresh/${minute}`))) {
        return refused(
          "slow_down",
          Math.max(1, Math.ceil(((minute + 1) * 60_000 - clock.now()) / 1000)),
        );
      }
    }
    const token = await this.#tokens.get(before.turn, { fresh: refreshRejected });
    // Sides may have been switched meanwhile. Nothing may await after this.
    const after = await this.#activeSide.read();
    if (after.turn !== before.turn || !this.#mayAct(side, after)) {
      return refused("not_active");
    }
    return { kind: "granted", token };
  }

  #mayAct(side: string, state: ActiveSide): boolean {
    return (
      state.active === side &&
      this.deps.clock.now() >= state.earliestActivationAt
    );
  }

  #refuse(
    outcome: Refused,
    caller?: AuthenticatedCaller,
    details: Pick<
      Extract<BrokerEvent, { type: "token_refused" }>,
      "dependency" | "problem" | "status"
    > = {},
  ): TokenOutcome {
    this.deps.report({
      type: "token_refused",
      code: outcome.code,
      ...(caller ? { side: caller.side, kid: caller.kid } : {}),
      ...details,
    });
    return outcome;
  }
}

/** Whether FCM refused the last token. Null unless it is exactly a TokenRequest. */
function readRequest(body: Uint8Array<ArrayBuffer>): boolean | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    return fromJsonString(TokenRequestSchema, text).refreshRejected;
  } catch {
    return null;
  }
}
