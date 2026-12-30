import type { Dependency, DependencyProblem } from "./google.js";

/**
 * What the broker may log. As in the relay, the type is closed on purpose: no
 * field can have a message, header, body, token or signature.
 */
export type BrokerEvent =
  | {
      readonly type: "token_granted";
      readonly side: string;
      readonly kid: string;
      readonly turn: string;
      readonly refreshRejected: boolean;
    }
  | {
      readonly type: "token_refused";
      readonly code: Refusal;
      /** Only of callers that were authenticated. */
      readonly side?: string;
      readonly kid?: string;
      /** What was unavailable. */
      readonly dependency?: Dependency;
      readonly problem?: DependencyProblem;
      /** The HTTP status that it answered with. */
      readonly status?: number;
    }
  /** With the class of the error, never its message. */
  | { readonly type: "internal_error"; readonly errorName: string };

export type Refusal =
  | "not_authenticated"
  | "too_old"
  | "already_used"
  | "not_active"
  | "slow_down"
  | "unavailable";

export type ReportEvent = (event: BrokerEvent) => void;
