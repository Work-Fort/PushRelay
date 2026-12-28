/**
 * Typed errors that the relay answers with. Messages are fixed texts, safe to
 * show: never put a credential, provider token or other input in one.
 */
export type RelayErrorCode =
  | "invalid_request"
  | "invalid_device_credential"
  | "invalid_dpop_proof"
  | "invalid_token"
  | "not_found"
  | "method_not_allowed"
  | "pending_refused"
  | "device_gone"
  | "misdirected_request"
  | "rate_limited"
  | "internal"
  | "provider_unavailable";

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
}

const specs: Record<RelayErrorCode, ErrorSpec> = {
  invalid_request: { status: 400, title: "Malformed request" },
  invalid_device_credential: { status: 401, title: "Device credential refused" },
  invalid_dpop_proof: { status: 401, title: "DPoP proof refused" },
  invalid_token: { status: 401, title: "Wake token refused" },
  not_found: { status: 404, title: "Not found" },
  method_not_allowed: { status: 405, title: "Method not allowed" },
  // Doesn't say why: unknown, used, expired, superseded or a wrong challenge.
  pending_refused: { status: 409, title: "Pending handle or challenge refused" },
  device_gone: { status: 410, title: "Device is gone" },
  misdirected_request: { status: 421, title: "Request is for another origin" },
  rate_limited: { status: 429, title: "Rate limited" },
  internal: { status: 500, title: "Internal error" },
  provider_unavailable: { status: 503, title: "Push provider unavailable" },
};

const authenticateChallenges: Partial<Record<RelayErrorCode, string>> = {
  invalid_device_credential: 'Bearer error="invalid_token"',
  invalid_dpop_proof: 'DPoP error="invalid_dpop_proof", algs="EdDSA"',
  invalid_token: 'DPoP error="invalid_token", algs="EdDSA"',
};

const retryAfter = (seconds: number) => ({
  "Retry-After": String(Math.max(1, Math.ceil(seconds))),
});

export class RelayError extends Error {
  override readonly name = "RelayError";
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    readonly code: RelayErrorCode,
    headers: Readonly<Record<string, string>> = {},
  ) {
    super(specs[code].title);
    this.status = specs[code].status;
    const challenge = authenticateChallenges[code];
    this.headers = challenge
      ? { ...headers, "WWW-Authenticate": challenge }
      : headers;
  }

  static rateLimited(retryAfterSeconds: number): RelayError {
    return new RelayError("rate_limited", retryAfter(retryAfterSeconds));
  }

  static providerUnavailable(retryAfterSeconds?: number): RelayError {
    return new RelayError(
      "provider_unavailable",
      retryAfterSeconds === undefined ? {} : retryAfter(retryAfterSeconds),
    );
  }
}

/** The deployment lacks something. Not caused by a request. */
export class ConfigurationError extends Error {
  override readonly name = "ConfigurationError";
}

/** The permission to act ended before a change was saved, so it wasn't. */
export class PermissionExpiredError extends Error {
  override readonly name = "PermissionExpiredError";

  constructor() {
    super("permission to act has expired");
  }
}

/** A stored token was sealed with a key that the keyring doesn't have. */
export class UnknownKeyError extends Error {
  override readonly name = "UnknownKeyError";

  /** `keyId` names the key. It is not a secret. */
  constructor(readonly keyId: string) {
    super("sealed with an unknown key");
  }
}
