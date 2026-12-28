import { importPKCS8, SignJWT } from "jose";
import {
  ConfigurationError,
  createFixedOriginFetch,
  type ClockPort,
  type EpochMillis,
  type Fetch,
} from "../../core/index.js";
import { readAnswer, type Answer } from "./answer.js";

const tokenOrigin = "https://oauth2.googleapis.com";
const scope = "https://www.googleapis.com/auth/firebase.messaging";
const assertionSeconds = 60 * 60;
/** A token this close to its end isn't used any more. */
const marginMillis = 5 * 60 * 1000;

export interface ServiceAccount {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: string;
  readonly privateKeyId: string;
}

/**
 * Reads the JSON key file of a Google service account. Its URLs are ignored:
 * the relay only ever talks to Google's fixed origins.
 */
export function parseServiceAccount(json: string): ServiceAccount {
  let file: Record<string, unknown> | null;
  try {
    file = JSON.parse(json);
  } catch {
    // Without the cause, whose message quotes the text.
    throw new ConfigurationError("service account is not JSON");
  }
  const read = (name: string): string => {
    const value = file?.[name];
    if (typeof value !== "string" || value === "") {
      throw new ConfigurationError(`service account has no ${name}`);
    }
    return value;
  };
  const projectId = read("project_id");
  // It becomes part of a path.
  if (!/^[a-z][a-z0-9-]*$/.test(projectId)) {
    throw new ConfigurationError("service account has a malformed project_id");
  }
  return {
    projectId,
    clientEmail: read("client_email"),
    privateKey: read("private_key"),
    privateKeyId: read("private_key_id"),
  };
}

export type AccessTokenResult =
  | { readonly kind: "token"; readonly accessToken: string }
  | { readonly kind: "failed"; readonly answer: Answer };

/** Gets OAuth 2.0 access tokens for FCM with a signed JWT (RFC 7523). */
export class AccessTokens {
  readonly #fetch: ReturnType<typeof createFixedOriginFetch>;
  /**
   * Only finished results. Concurrent calls may each get a token: in Workers a
   * request can't wait for the I/O of another one.
   */
  #cached: { readonly accessToken: string; readonly until: EpochMillis } | null =
    null;

  constructor(
    private readonly account: ServiceAccount,
    private readonly clock: ClockPort,
    fetch: Fetch,
  ) {
    this.#fetch = createFixedOriginFetch(tokenOrigin, fetch);
  }

  async get(timeoutMillis: number): Promise<AccessTokenResult> {
    if (this.#cached && this.clock.now() < this.#cached.until) {
      return { kind: "token", accessToken: this.#cached.accessToken };
    }
    const assertion = await this.#sign();
    const now = this.clock.now();
    const answer = await readAnswer(() =>
      this.#fetch("/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }),
        signal: AbortSignal.timeout(timeoutMillis),
      }),
    );
    if (answer?.status !== 200) return { kind: "failed", answer };
    const { access_token: accessToken, expires_in: expiresIn } = (answer.json ??
      {}) as Record<string, unknown>;
    if (typeof accessToken !== "string" || typeof expiresIn !== "number") {
      return { kind: "failed", answer: null };
    }
    this.#cached = { accessToken, until: now + expiresIn * 1000 - marginMillis };
    return { kind: "token", accessToken };
  }

  /** Forgets a token that was refused, unless there is a newer one. */
  forget(accessToken: string): void {
    if (this.#cached?.accessToken === accessToken) this.#cached = null;
  }

  async #sign(): Promise<string> {
    const { clientEmail, privateKey, privateKeyId } = this.account;
    let key: CryptoKey;
    try {
      key = await importPKCS8(privateKey, "RS256");
    } catch {
      throw new ConfigurationError("service account has an unusable private_key");
    }
    const issuedAt = Math.floor(this.clock.now() / 1000);
    return new SignJWT({ scope })
      .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: privateKeyId })
      .setIssuer(clientEmail)
      .setAudience(`${tokenOrigin}/token`)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + assertionSeconds)
      .sign(key);
  }
}
