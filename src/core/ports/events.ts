/**
 * What the relay may report about itself. The type is closed on purpose: it has
 * no field for a message, header, body, credential or provider token, so none
 * can end up in a log.
 */
export type RelayEvent =
  | InternalErrorEvent
  | KeyRotationEvent
  | TokenBrokerFailedEvent;

/** No access token and no permission to act came from the token broker. */
export interface TokenBrokerFailedEvent {
  readonly type: "token_broker_failed";
  /** One of a fixed list, never what the broker wrote. */
  readonly reason: TokenBrokerFailure;
}

export type TokenBrokerFailure =
  | "not_authenticated"
  | "already_used"
  | "too_old"
  | "not_active"
  | "slow_down"
  | "unavailable"
  /** Timeout or network error. */
  | "unreachable"
  | "redirect_refused"
  /** Not what the contract says, or already expired. */
  | "bad_answer"
  /** Of an earlier turn than one that was seen before. */
  | "older_turn"
  /** The token that FCM has refused, again. */
  | "same_token";

export interface InternalErrorEvent {
  readonly type: "internal_error";
  /** The route's fixed path, not the requested URL, or "scheduled". */
  readonly route: string;
  /** The class of the error, never its message. */
  readonly errorName: string;
}

/** The result of `verifyKeyRotation`, after a sweep. */
export interface KeyRotationEvent extends KeyRotationProgress {
  readonly type: "key_rotation";
  readonly rowsRewrapped: number;
}

/** Counts and key IDs only. Every shard is in exactly one of the four groups. */
export interface KeyRotationProgress {
  /** The active key, with which everything should be sealed. */
  readonly targetKeyId: string;
  /** Whether nothing stored needs any other key than the target. */
  readonly retirementSafe: boolean;
  readonly shardsTotal: number;
  readonly shardsComplete: number;
  /** Never swept for this target key, or not reachable. */
  readonly shardsMissing: number;
  readonly shardsInProgress: number;
  /** With tokens that can't be opened. */
  readonly shardsBlocked: number;
  readonly remainingDevices: number;
  readonly remainingPending: number;
  readonly failedRows: number;
  /** Keys that stored tokens need and the keyring lacks. */
  readonly unknownKeyIds: readonly string[];
}

export interface EventPort {
  report(event: RelayEvent): void;
}
