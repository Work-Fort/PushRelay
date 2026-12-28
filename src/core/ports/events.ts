/**
 * What the relay may report about itself. The type is closed on purpose: it has
 * no field for a message, header, body, credential or provider token, so none
 * can end up in a log.
 */
export interface RelayEvent {
  readonly type: "internal_error";
  /** The route's fixed path, not the requested URL. */
  readonly route: string;
  /** The class of the error, never its message. */
  readonly errorName: string;
}

export interface EventPort {
  report(event: RelayEvent): void;
}
