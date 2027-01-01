import { createHash, createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import type {
  EpochMillis,
  PushMessage,
  PushResult,
  Quotas,
  Shard,
  StorePort,
} from "../../src/core/index.js";

export interface Call {
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly now?: EpochMillis;
  /** What the provider answers. Accepts by default. */
  readonly push?: PushResult;
  readonly quotas?: Partial<Quotas>;
  readonly address?: string;
  /** The relay's PROVIDER_TOKEN_KEYS. */
  readonly keyring?: string;
}

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: any;
  /** What was pushed during the call. */
  readonly sent: readonly PushMessage[];
}

/** A whole relay with fake providers, in this process or in workerd. */
export interface TestRelay {
  readonly origin: string;
  readonly store: StorePort;
  call(call: Call): Promise<Answer>;
  /** `authorizeWake` by itself, for a wake token that has no shard. */
  authorize(input: {
    readonly headers: Readonly<Record<string, string>>;
    readonly shard: Shard;
    readonly url: string;
    readonly now: EpochMillis;
  }): Promise<Answer>;
}

export const startOfTests = Date.parse("2026-12-28T09:00:00Z");

export interface PrivateJwk {
  readonly kty: string;
  readonly crv: string;
  readonly d: string;
  readonly x: string;
}

interface DpopStep {
  readonly now: number;
  readonly authorization: string;
  readonly signed_with: string;
  readonly proof_header: string;
  readonly proof_payload: string;
  readonly dpop: string;
  readonly expect: { readonly http_status: number; readonly error?: string };
}

const readFixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../fixtures/proto-v0.203.0/${name}`, import.meta.url),
      "utf8",
    ),
  );

export const dpopFixture = readFixture("dpop_ed25519.json") as {
  keys: { id: string; private_key_jwk: PrivateJwk; jkt: string }[];
  registration: { wake_token: string; ath: string; bound_key: string };
  relay: { url: string };
  cases: { id: string; steps: DpopStep[] }[];
};

export const lifecycleFixture = readFixture("push_relay.json") as {
  vectors: {
    id: string;
    services: string[];
    steps: {
      kind: "call" | "message" | "event";
      caller?: string;
      route?: string;
      request?: Record<string, unknown>;
      message?: Record<string, unknown>;
      expect?: {
        http_status: number;
        response?: Record<string, unknown>;
        effects?: string[];
      };
    }[];
  }[];
};

export function fixtureKey(id: string) {
  const key = dpopFixture.keys.find((candidate) => candidate.id === id);
  if (!key) throw new Error(`no key ${id}`);
  return key;
}

export const fort = fixtureKey("fort").private_key_jwk;
export const otherFort = fixtureKey("other-fort").private_key_jwk;

export const publicJwk = ({ kty, crv, x }: PrivateJwk) => ({ kty, crv, x });
export const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("base64url");
const base64Url = (text: string) => Buffer.from(text).toString("base64url");

export function signJws(header: string, payload: string, key: PrivateJwk) {
  const input = `${base64Url(header)}.${base64Url(payload)}`;
  const signer = createPrivateKey({ key: { ...key }, format: "jwk" });
  const signature = sign(null, Buffer.from(input), signer);
  return `${input}.${signature.toString("base64url")}`;
}

export function createProof(
  wakeToken: string,
  url: string,
  now: EpochMillis,
  key = fort,
  change: Readonly<Record<string, unknown>> = {},
): string {
  return signJws(
    JSON.stringify({ typ: "dpop+jwt", alg: "EdDSA", jwk: publicJwk(key) }),
    JSON.stringify({
      jti: randomUUID(),
      htm: "POST",
      htu: url,
      iat: Math.floor(now / 1000),
      ath: sha256(wakeToken),
      ...change,
    }),
    key,
  );
}

/** What a device and a Fort do with a relay. */
export class Client {
  readonly address = `test-address-${randomUUID()}`;
  now = startOfTests;
  /** The relay's PROVIDER_TOKEN_KEYS from now on, if not the default. */
  keyring: string | undefined;

  constructor(readonly relay: TestRelay) {}

  call(path: string, body: unknown = {}, more: Partial<Call> = {}) {
    return this.relay.call({
      path,
      body,
      now: this.now,
      address: this.address,
      ...(this.keyring ? { keyring: this.keyring } : {}),
      ...more,
    });
  }

  manage(credential: string, path: string, body: unknown = {}, more = {}) {
    const headers = { Authorization: `Bearer ${credential}` };
    return this.call(path, body, { headers, ...more });
  }

  async beginEnrollment(providerToken = `token-${randomUUID()}`) {
    const { body, sent } = await this.call("/v1/enrollments", {
      provider: "PUSH_PROVIDER_FCM",
      provider_token: providerToken,
    });
    return answerOf(body, sent);
  }

  async enroll(providerToken?: string) {
    const answer = await this.beginEnrollment(providerToken);
    const { body } = await this.call("/v1/enrollments/complete", answer);
    return {
      credential: body.device_credential as string,
      deviceId: body.device_id as string,
    };
  }

  async beginRotation(credential: string, providerToken = `token-${randomUUID()}`) {
    const { body, sent } = await this.manage(credential, "/v1/token-rotations", {
      provider_token: providerToken,
    });
    return answerOf(body, sent);
  }

  async register(credential: string, key = fort, ttlSeconds?: number) {
    const { body } = await this.manage(credential, "/v1/registrations", {
      sender_public_key_jwk: publicJwk(key),
      ttl_seconds: ttlSeconds,
    });
    return {
      registrationId: body.registration_id as string,
      wakeToken: body.wake_token as string,
    };
  }

  /** A wake with a fresh proof, unless `headers` say something else. */
  wake(
    wakeToken: string,
    {
      key = fort,
      headers = {},
      ...more
    }: Partial<Call> & { readonly key?: PrivateJwk } = {},
  ) {
    return this.call("/v1/wake", more.body ?? {}, {
      headers: {
        Authorization: `DPoP ${wakeToken}`,
        DPoP: createProof(wakeToken, this.wakeUrl, more.now ?? this.now, key),
        "Idempotency-Key": randomUUID(),
        ...headers,
      },
      ...more,
    });
  }

  get wakeUrl(): string {
    return `${this.relay.origin}/v1/wake`;
  }
}

function answerOf(body: { pending_handle: string }, sent: Answer["sent"]) {
  const payload = sent[0]?.payload;
  if (!payload || !("challenge" in payload)) throw new Error("no challenge");
  return { pending_handle: body.pending_handle, challenge: payload.challenge };
}
