import { OriginEscapeError, RedirectRefusedError } from "../../core/index.js";

/** What a Google API answered, or null if no whole answer came. */
export type Answer = {
  readonly status: number;
  readonly retryAfter: string | null;
  /** Undefined if the body isn't JSON. */
  readonly json: unknown;
} | null;

export async function readAnswer(
  send: () => Promise<Response>,
): Promise<Answer> {
  let response: Response;
  let text: string;
  try {
    response = await send();
    text = await response.text();
  } catch (error) {
    // Not an outage: Google's APIs don't redirect.
    if (
      error instanceof RedirectRefusedError ||
      error instanceof OriginEscapeError
    ) {
      throw error;
    }
    return null;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    retryAfter: response.headers.get("Retry-After"),
    json,
  };
}
