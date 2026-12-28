import { parseOrigin } from "./origin.js";

export type Fetch = (request: Request) => Promise<Response>;

/** A provider answered with a redirect, which the relay never follows. */
export class RedirectRefusedError extends Error {
  override readonly name = "RedirectRefusedError";

  constructor() {
    super("redirect refused");
  }
}

/** A path would have left the fixed origin. */
export class OriginEscapeError extends Error {
  override readonly name = "OriginEscapeError";

  constructor() {
    super("path leaves the fixed origin");
  }
}

/**
 * A fetch that can only reach one origin and never follows a redirect, for
 * requests that carry provider credentials and tokens.
 */
export function createFixedOriginFetch(
  origin: string,
  fetch: Fetch,
): (path: string, init?: RequestInit) => Promise<Response> {
  const fixedOrigin = parseOrigin(origin);
  return async (path, init) => {
    const url = new URL(path, fixedOrigin);
    if (!path.startsWith("/") || url.origin !== fixedOrigin) {
      throw new OriginEscapeError();
    }
    // Not redirect: "error", which not every runtime has.
    const response = await fetch(
      new Request(url, { ...init, redirect: "manual" }),
    );
    // Runtimes that hide a manual redirect give it status 0.
    if (
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel();
      throw new RedirectRefusedError();
    }
    return response;
  };
}
