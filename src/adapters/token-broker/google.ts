import {
  createFixedOriginFetch,
  OriginEscapeError,
  readTextWithin,
  RedirectRefusedError,
  type ClockPort,
  type EpochMillis,
  type Fetch,
} from "../../core/index.js";

export type Dependency = "metadata" | "nonces" | "active_side" | "iam";
export type DependencyProblem =
  /** Timeout or network error. */
  | "unreachable"
  | "redirect_refused"
  /** An HTTP status that isn't a success. */
  | "status"
  | "bad_answer"
  /** Everything together took too long. */
  | "deadline";

/** Something of Google's that is needed didn't work. Never retried here. */
export class DependencyError extends Error {
  override readonly name = "DependencyError";

  constructor(
    readonly dependency: Dependency,
    readonly problem: DependencyProblem,
    readonly status?: number,
  ) {
    super(`${dependency}: ${problem}`);
  }
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

/** The timeout of one request to Google. */
const timeoutMillis = 3000;
const maxAnswerBytes = 16 * 1024;

async function readAnswer(
  dependency: Dependency,
  send: (signal: AbortSignal) => Promise<Response>,
): Promise<Answer> {
  let answer: { status: number; headers: Headers; text: string | null };
  try {
    const response = await send(AbortSignal.timeout(timeoutMillis));
    const { status, headers } = response;
    answer = {
      status,
      headers,
      text: await readTextWithin(response, maxAnswerBytes),
    };
  } catch (error) {
    throw new DependencyError(
      dependency,
      error instanceof RedirectRefusedError || error instanceof OriginEscapeError
        ? "redirect_refused"
        : "unreachable",
    );
  }
  const { status, headers, text } = answer;
  // An error's body isn't looked at, so it may be any size.
  if (text === null && status === 200) {
    throw new DependencyError(dependency, "bad_answer");
  }
  return { status, headers, text: text ?? "" };
}

export function parseJson(dependency: Dependency, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new DependencyError(dependency, "bad_answer");
  }
}

export const isAccessToken = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]{1,8192}$/.test(value);

// Plain HTTP, but it never leaves the machine: Google's metadata server.
const metadataUrl =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
/** The own token isn't used any more when it is this close to its end. */
const ownTokenMarginMillis = 2 * 60 * 1000;

/**
 * Requests to Google as the service account that this process runs as. There is
 * deliberately no way to give it a key.
 */
export class GoogleClient {
  #own: { readonly token: string; readonly until: EpochMillis } | null = null;
  #loading: Promise<string> | null = null;

  constructor(
    private readonly clock: ClockPort,
    private readonly fetch: Fetch,
  ) {}

  /** A way to one API, which gets the own access token with each request. */
  api(
    dependency: Dependency,
    origin: string,
  ): (path: string, init: RequestInit) => Promise<Answer> {
    const send = createFixedOriginFetch(origin, this.fetch);
    return async (path, init) => {
      const token = await this.#ownToken();
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      const answer = await readAnswer(dependency, (signal) =>
        send(path, { ...init, headers, signal }),
      );
      if (answer.status === 401 && this.#own?.token === token) this.#own = null;
      return answer;
    };
  }

  #ownToken(): Promise<string> {
    if (this.#own && this.clock.now() < this.#own.until) {
      return Promise.resolve(this.#own.token);
    }
    return (this.#loading ??= this.#load().finally(() => {
      this.#loading = null;
    }));
  }

  async #load(): Promise<string> {
    const now = this.clock.now();
    const { status, headers, text } = await readAnswer(
      "metadata",
      async (signal) => {
        const response = await this.fetch(
          new Request(metadataUrl, {
            headers: { "Metadata-Flavor": "Google" },
            redirect: "manual",
            signal,
          }),
        );
        if (
          response.status === 0 ||
          (response.status >= 300 && response.status < 400)
        ) {
          await response.body?.cancel();
          throw new RedirectRefusedError();
        }
        return response;
      },
    );
    if (status !== 200) throw new DependencyError("metadata", "status", status);
    const { access_token: token, expires_in: seconds } = (parseJson(
      "metadata",
      text,
    ) ?? {}) as Record<string, unknown>;
    if (
      // Something else that has that name doesn't send this.
      headers.get("Metadata-Flavor") !== "Google" ||
      !isAccessToken(token) ||
      typeof seconds !== "number" ||
      !(seconds > 0)
    ) {
      throw new DependencyError("metadata", "bad_answer");
    }
    this.#own = { token, until: now + seconds * 1000 - ownTokenMarginMillis };
    return token;
  }
}
