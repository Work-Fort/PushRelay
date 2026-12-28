import {
  create,
  fromJsonString,
  type DescMessage,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { toWireJsonString } from "@workfort/proto";
import {
  TokenErrorCode,
  TokenErrorSchema,
  TokenRequestSchema,
  TokenResponseSchema,
} from "../../src/gen/workfort/pushrelay/token/v1/token_pb.js";

export const brokerOrigin = "https://token.example.com";
export const brokerEnvironment = "test";
export const projectId = "example-project";

/** Synthetic keys: 48 equal characters' worth of bytes each. */
const callerKeys = {
  w1: "AQEB".repeat(16),
  w2: "AgIC".repeat(16),
  h1: "AwMD".repeat(16),
};
export type CallerKeyId = keyof typeof callerKeys;

/** A value for FCM_TOKEN_BROKER_KEYS. The active key comes first. */
export const callerKeyring = (...ids: [CallerKeyId, ...CallerKeyId[]]) =>
  JSON.stringify({
    active: ids[0],
    keys: Object.fromEntries(ids.map((id) => [id, callerKeys[id]])),
  });

export const brokerSettings = (...ids: [CallerKeyId, ...CallerKeyId[]]) => ({
  FCM_TOKEN_BROKER_ORIGIN: brokerOrigin,
  FCM_TOKEN_BROKER_ENVIRONMENT: brokerEnvironment,
  FCM_TOKEN_BROKER_KEYS: callerKeyring(...ids),
  FCM_PROJECT_ID: projectId,
  FCM_ANDROID_PACKAGE: "com.example.app",
});

export type Side = "worker" | "container";

const base64Url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const fromBase64Url = (text: string) =>
  Uint8Array.from(
    atob(text.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );
const utf8 = new TextEncoder();

const answer = <Desc extends DescMessage>(
  status: number,
  schema: Desc,
  init: MessageInitShape<Desc>,
) =>
  new Response(toWireJsonString(schema, create(schema, init)), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
    },
  });

export const brokerError = (code: TokenErrorCode, retryAfterSeconds?: number) =>
  answer(
    code === TokenErrorCode.NOT_AUTHENTICATED ? 401 : 503,
    TokenErrorSchema,
    { code, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) },
  );

const authorization =
  /^PushRelay-HMAC-SHA384 v=1,kid=([A-Za-z0-9_-]{1,32}),ts=(\d{1,12}),nonce=([A-Za-z0-9_-]{32}),sig=([A-Za-z0-9_-]{64})$/;

/** How long both sides wait in a move, so that nothing old works any more. */
export const drainMillis = 66 * 60 * 1000;

/**
 * The token service of token.proto, as strict as the contract says and written
 * from it alone. In place of Google it makes up tokens.
 */
export class FakeTokenBroker {
  /** The callers that are known now. Remove one to end its key. */
  readonly callers = new Map<string, Side>([
    ["w1", "worker"],
    ["h1", "container"],
  ]);
  active: Side | "neither" = "worker";
  turn = 1n;
  tokenSeconds = 3600;
  /** Like the token's, unless set. */
  permissionSeconds: number | undefined;
  /** Answers instead of the usual ones, each used once. */
  readonly answers: (() => Response | Promise<Response>)[] = [];
  /** How long a request takes. */
  delayMillis = 0;
  /** All requests that were authenticated. */
  readonly requests: { kid: string; refreshRejected: boolean }[] = [];
  /** How often Google would have been asked. */
  readonly minted: string[] = [];
  running = 0;
  maxRunning = 0;

  readonly #nonces = new Set<string>();
  readonly #forcedMinutes = new Set<number>();
  #current: { token: string; expiresAt: number } | null = null;
  readonly #expiries = new Map<string, number>();
  #drainEndsAt = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** What FCM would say. */
  accepts(token: string): boolean {
    return this.now() < (this.#expiries.get(token) ?? 0);
  }

  /** Google doesn't take this token any more, before its end. */
  revoke(token: string): void {
    this.#expiries.delete(token);
  }

  /** Begins a move: nobody gets anything new. */
  drain(): void {
    this.active = "neither";
    this.turn += 1n;
    this.#current = null;
    this.#drainEndsAt = this.now() + drainMillis;
  }

  activate(side: Side): void {
    if (this.now() < this.#drainEndsAt) throw new Error("still draining");
    this.active = side;
    this.turn += 1n;
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    this.running += 1;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    try {
      if (this.delayMillis > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMillis));
      }
      return await this.#answer(request);
    } finally {
      this.running -= 1;
    }
  };

  async #answer(request: Request): Promise<Response> {
    const refused = brokerError(TokenErrorCode.NOT_AUTHENTICATED);
    const { origin, pathname, search } = new URL(request.url);
    const body = await request.text();
    if (
      origin !== brokerOrigin ||
      pathname !== "/v1/token" ||
      search !== "" ||
      request.url.includes("?") ||
      request.method !== "POST" ||
      utf8.encode(body).byteLength > 1024
    ) {
      return refused;
    }
    const [, kid = "", time = "", nonce = "", signature = ""] =
      authorization.exec(request.headers.get("Authorization") ?? "") ?? [];
    const side = this.callers.get(kid);
    if (!side) return refused;
    const key = await crypto.subtle.importKey(
      "raw",
      fromBase64Url(callerKeys[kid as CallerKeyId]),
      { name: "HMAC", hash: "SHA-384" },
      false,
      ["verify"],
    );
    const hash = await crypto.subtle.digest("SHA-384", utf8.encode(body));
    const signed = `pushrelay-token-request-v1\npushrelay-token\n${brokerEnvironment}\n${kid}\nPOST\n/v1/token\n${time}\n${nonce}\n${base64Url(hash)}`;
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      fromBase64Url(signature),
      utf8.encode(signed),
    );
    if (!valid) return refused;

    // Nothing awaits from here on, so a nonce can't pass twice.
    const age = Math.floor(this.now() / 1000) - Number(time);
    if (age > 60 || age < -5) return brokerError(TokenErrorCode.TOO_OLD);
    if (this.#nonces.has(nonce)) return brokerError(TokenErrorCode.ALREADY_USED);
    this.#nonces.add(nonce);
    let refreshRejected: boolean;
    try {
      ({ refreshRejected } = fromJsonString(TokenRequestSchema, body));
    } catch {
      return refused;
    }
    this.requests.push({ kid, refreshRejected });
    const instead = this.answers.shift();
    if (instead) return instead();
    if (this.active !== side) return brokerError(TokenErrorCode.NOT_ACTIVE);
    return this.#grant(refreshRejected);
  }

  #grant(refreshRejected: boolean): Response {
    const now = this.now();
    if (refreshRejected) {
      const minute = Math.floor(now / 60_000);
      if (this.#forcedMinutes.has(minute)) {
        const seconds = 60 - Math.floor((now % 60_000) / 1000);
        return brokerError(TokenErrorCode.SLOW_DOWN, seconds);
      }
      this.#forcedMinutes.add(minute);
      this.#current = null;
    }
    if (!this.#current || now >= this.#current.expiresAt - 5 * 60_000) {
      const token = `broker-token-${this.turn}-${this.minted.length + 1}`;
      const expiresAt = now + this.tokenSeconds * 1000;
      this.minted.push(token);
      this.#expiries.set(token, expiresAt);
      this.#current = { token, expiresAt };
    }
    const { token, expiresAt } = this.#current;
    return answer(200, TokenResponseSchema, {
      accessToken: token,
      expiresAt: timestampFromMs(expiresAt),
      turn: this.turn,
      permissionExpiresAt: timestampFromMs(
        this.permissionSeconds === undefined
          ? expiresAt
          : Math.min(expiresAt, now + this.permissionSeconds * 1000),
      ),
    });
  }
}
