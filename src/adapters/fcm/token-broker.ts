import {
  create,
  fromJsonString,
  type DescMessage,
  type MessageShape,
} from "@bufbuild/protobuf";
import { timestampMs, type Timestamp } from "@bufbuild/protobuf/wkt";
import { toWireJsonString } from "@workfort/proto";
import { fromBase64Url, toBase64Url } from "../../core/crypto/encoding.js";
import {
  ConfigurationError,
  createFixedOriginFetch,
  isKeyId,
  OriginEscapeError,
  parseOrigin,
  readTextWithin,
  RedirectRefusedError,
  type ClockPort,
  type Fetch,
  type TokenBrokerFailure,
} from "../../core/index.js";
import {
  TokenErrorCode,
  TokenErrorSchema,
  TokenRequestSchema,
  TokenResponseSchema,
  type TokenResponse,
} from "../../gen/workfort/pushrelay/token/v1/token_pb.js";
import type { TokenGrant, TokenResult } from "./token-source.js";

// The contract is in proto/workfort/pushrelay/token/v1/token.proto.
const path = "/v1/token";
const serviceName = "pushrelay-token";
const protocol = "pushrelay-token-request-v1";
const keyBytes = 48;
const maxKeys = 2;
const maxAnswerBytes = 16 * 1024;
/** No token lasts longer, plus how far the two clocks may be apart. */
const maxLifetimeMillis = (60 * 60 + 60) * 1000;

export interface CallerKeys {
  /** The key that signs. */
  readonly activeId: string;
  readonly keys: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
}

export interface TokenBrokerConfig {
  readonly origin: string;
  /** Such as "production". A broker of another environment refuses the relay. */
  readonly environment: string;
  readonly callerKeys: CallerKeys;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads {"active":"<key ID>","keys":{"<key ID>":"<key>", ...}} with one or two
 * keys, each 48 random bytes as base64url without padding. Errors never say
 * anything of what is in it.
 */
export function parseCallerKeys(json: string): CallerKeys {
  const refuse = (problem: string) =>
    new ConfigurationError(`token broker keyring ${problem}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw refuse("is not JSON");
  }
  if (!isObject(parsed) || !isObject(parsed["keys"])) {
    throw refuse("has no keys object");
  }
  const entries = Object.entries(parsed["keys"]);
  if (entries.length === 0 || entries.length > maxKeys) {
    throw refuse(`must have 1 or ${maxKeys} keys`);
  }
  const keys = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [keyId, key] of entries) {
    if (!isKeyId(keyId)) throw refuse("has a bad key ID");
    let bytes: Uint8Array<ArrayBuffer> | null = null;
    try {
      if (typeof key === "string") bytes = fromBase64Url(key);
    } catch {
      // Refused below.
    }
    if (bytes?.byteLength !== keyBytes) throw refuse("has a malformed key");
    keys.set(keyId, bytes);
  }
  const activeId = parsed["active"];
  if (typeof activeId !== "string" || !keys.has(activeId)) {
    throw refuse("doesn't have its active key");
  }
  return { activeId, keys };
}

/** Throws a ConfigurationError that names the setting and not its value. */
export function parseTokenBrokerConfig(settings: {
  readonly origin: string;
  readonly environment: string;
  readonly keys: string;
}): TokenBrokerConfig {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(settings.environment)) {
    throw new ConfigurationError("token broker environment is malformed");
  }
  return {
    origin: parseOrigin(settings.origin),
    environment: settings.environment,
    callerKeys: parseCallerKeys(settings.keys),
  };
}

const failures: Partial<Record<TokenErrorCode, TokenBrokerFailure>> = {
  [TokenErrorCode.NOT_AUTHENTICATED]: "not_authenticated",
  [TokenErrorCode.ALREADY_USED]: "already_used",
  [TokenErrorCode.TOO_OLD]: "too_old",
  [TokenErrorCode.NOT_ACTIVE]: "not_active",
  [TokenErrorCode.SLOW_DOWN]: "slow_down",
};

const unavailable = (
  reason: TokenBrokerFailure,
  retryAfterSeconds?: number,
): TokenResult => ({
  kind: "unavailable",
  reason,
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
});

/**
 * Asks the token broker, with a signature that is good for one request. It never
 * tries anything else, such as another origin, key or kind of credential.
 */
export class TokenBroker {
  readonly #fetch: ReturnType<typeof createFixedOriginFetch>;

  constructor(
    private readonly config: TokenBrokerConfig,
    private readonly clock: ClockPort,
    fetch: Fetch,
  ) {
    this.#fetch = createFixedOriginFetch(config.origin, fetch);
  }

  async request(
    { refreshRejected }: { readonly refreshRejected: boolean },
    signal: AbortSignal,
  ): Promise<TokenResult> {
    const body = toWireJsonString(
      TokenRequestSchema,
      create(TokenRequestSchema, { refreshRejected }),
    );
    let response: Response;
    let text: string | null;
    try {
      response = await this.#fetch(path, {
        method: "POST",
        headers: {
          Authorization: await this.#authorization(body),
          "Cache-Control": "no-store",
          "Content-Type": "application/json",
        },
        body,
        signal,
      });
      text = await readTextWithin(response, maxAnswerBytes);
    } catch (error) {
      return unavailable(
        error instanceof RedirectRefusedError ||
          error instanceof OriginEscapeError
          ? "redirect_refused"
          : "unreachable",
      );
    }
    if (response.status === 200) {
      const message = decode(TokenResponseSchema, text);
      const grant = message && toGrant(message, this.clock.now());
      return grant ? { kind: "granted", grant } : unavailable("bad_answer");
    }
    const error = decode(TokenErrorSchema, text);
    return unavailable(
      (error && failures[error.code]) ?? "unavailable",
      error?.retryAfterSeconds,
    );
  }

  async #authorization(body: string): Promise<string> {
    const { environment, callerKeys } = this.config;
    const kid = callerKeys.activeId;
    const time = String(Math.floor(this.clock.now() / 1000));
    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
    const utf8 = new TextEncoder();
    const bodyHash = await crypto.subtle.digest("SHA-384", utf8.encode(body));
    const signed = [
      protocol,
      serviceName,
      environment,
      kid,
      "POST",
      path,
      time,
      nonce,
      toBase64Url(new Uint8Array(bodyHash)),
    ].join("\n");
    const key = await crypto.subtle.importKey(
      "raw",
      // `parseCallerKeys` made sure that it is there.
      callerKeys.keys.get(kid) as Uint8Array<ArrayBuffer>,
      { name: "HMAC", hash: "SHA-384" },
      false,
      ["sign"],
    );
    const signature = toBase64Url(
      new Uint8Array(
        await crypto.subtle.sign("HMAC", key, utf8.encode(signed)),
      ),
    );
    return `PushRelay-HMAC-SHA384 v=1,kid=${kid},ts=${time},nonce=${nonce},sig=${signature}`;
  }
}

/** Null unless it is exactly such a message. Unknown fields are refused. */
function decode<Desc extends DescMessage>(
  schema: Desc,
  text: string | null,
): MessageShape<Desc> | null {
  if (text === null) return null;
  try {
    return fromJsonString(schema, text);
  } catch {
    return null;
  }
}

/** Null if something is missing, over or too good to be true. */
function toGrant(message: TokenResponse, now: number): TokenGrant | null {
  const millis = (time: Timestamp | undefined) =>
    time ? timestampMs(time) : Number.NaN;
  const { accessToken, turn } = message;
  const expiresAt = millis(message.expiresAt);
  const permissionExpiresAt = millis(message.permissionExpiresAt);
  const valid =
    /^[\x21-\x7e]{1,8192}$/.test(accessToken) &&
    turn > 0n &&
    now < permissionExpiresAt &&
    permissionExpiresAt <= expiresAt &&
    expiresAt <= now + maxLifetimeMillis;
  return valid ? { accessToken, expiresAt, turn, permissionExpiresAt } : null;
}
