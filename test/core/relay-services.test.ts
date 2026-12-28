import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FakeApnsProvider,
  FakeFcmProvider,
  ManualClock,
  MemoryRateLimiter,
  MemoryStore,
} from "../../src/adapters/memory/index.js";
import { AesGcmSecretBox } from "../../src/adapters/webcrypto/aes-gcm-secret-box.js";
import {
  createRelayHandler,
  type PushMessage,
  type PushResult,
  type Quotas,
  type RelayEvent,
} from "../../src/core/index.js";
import {
  Client,
  fort,
  publicJwk,
  type Answer,
  type TestRelay,
} from "../support/test-relay.js";

const origin = "https://relay.example.com";

/** Calls a hook during the send, when the relay's state can still change. */
class HookedFcm extends FakeFcmProvider {
  onSend: ((message: PushMessage) => Promise<PushResult>) | undefined;
  override async send(message: PushMessage): Promise<PushResult> {
    const hook = this.onSend;
    this.onSend = undefined;
    if (!hook) return super.send(message);
    this.sent.push(message);
    return hook(message);
  }
}

let fcm: HookedFcm;
let events: RelayEvent[];
let quotas: Partial<Quotas>;
let client: Client;

beforeEach(async () => {
  fcm = new HookedFcm();
  events = [];
  quotas = {};
  const clock = new ManualClock();
  const store = new MemoryStore();
  const ports = {
    origin,
    store,
    fcm,
    apns: new FakeApnsProvider(),
    clock,
    rateLimiter: new MemoryRateLimiter(clock),
    secretBox: await AesGcmSecretBox.create("AQEB".repeat(10) + "AQE"),
    events: { report: (event: RelayEvent) => events.push(event) },
    clientAddress: () => "192.0.2.1",
  };
  const relay: TestRelay = {
    origin,
    store,
    call: async ({ path, headers = {}, body }): Promise<Answer> => {
      const before = fcm.sent.length;
      const response = await createRelayHandler({ ...ports, quotas })(
        new Request(origin + path, {
          method: "POST",
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body: text ? JSON.parse(text) : undefined,
        sent: fcm.sent.slice(before),
      };
    },
    authorize: () => Promise.reject(new Error("not used")),
  };
  client = new Client(relay);
  client.now = clock.now();
});

const begin = (body: unknown) => client.call("/v1/enrollments", body);
const grant = async () => {
  const { credential } = await client.enroll();
  return { credential, ...(await client.register(credential)) };
};

describe("a request body", () => {
  it.each([
    "{",
    "[]",
    "null",
    '"text"',
    '{"provider":1.5}',
    "{}",
    '{"provider":"PUSH_PROVIDER_FCM"}',
    '{"provider":"PUSH_PROVIDER_FCM","provider_token":""}',
    '{"provider":"PUSH_PROVIDER_FCM","provider_token":"a b"}',
    '{"provider":"PUSH_PROVIDER_FCM","provider_token":"../a"}',
    '{"provider":"PUSH_PROVIDER_OTHER","provider_token":"a"}',
    `{"provider":"PUSH_PROVIDER_FCM","provider_token":"a","x":"${"a".repeat(16_384)}"}`,
  ])("can't be %.60s", async (body) => {
    const answer = await begin(body);
    expect([answer.status, answer.sent]).toEqual([400, []]);
  });
});

describe("a challenge that isn't accepted", () => {
  const body = { provider: "PUSH_PROVIDER_FCM", provider_token: "token" };

  it("is a 503 if the provider is unavailable", async () => {
    fcm.nextResult = { kind: "unavailable", retryAfterSeconds: 7 };
    const answer = await begin(body);
    expect(answer.status).toBe(503);
    expect(answer.headers.get("Retry-After")).toBe("7");
  });

  it.each(["unregistered", "rejected"] as const)("doesn't say %s", async (kind) => {
    fcm.nextResult = { kind };
    const answer = await begin(body);
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body)).toEqual(["pending_handle", "expires_at"]);
  });
});

describe("a sender key", () => {
  const { x } = publicJwk(fort);
  const jwk = publicJwk(fort);
  it.each([
    ["missing", undefined],
    ["private", { ...jwk, d: fort.d }],
    ["of another type", { ...jwk, kty: "EC" }],
    ["of another curve", { ...jwk, crv: "X25519" }],
    ["without x", { kty: "OKP", crv: "Ed25519" }],
    ["too short", { ...jwk, x: x.slice(4) }],
    ["padded", { ...jwk, x: `${x}=` }],
    // Decodes to the same bytes: the last 2 bits of the text are unused.
    ["not canonical", { ...jwk, x: `${x.slice(0, -1)}p` }],
  ])("can't be %s", async (_, sender_public_key_jwk) => {
    const { credential } = await client.enroll();
    for (const body of [
      { sender_public_key_jwk },
      { senderPublicKeyJwk: sender_public_key_jwk },
    ]) {
      const answer = await client.manage(credential, "/v1/registrations", body);
      expect(answer.status).toBe(400);
    }
  });
});

it("caps the lifetime of a grant", async () => {
  const { credential } = await client.enroll();
  const register = (ttl_seconds: number) =>
    client.manage(credential, "/v1/registrations", {
      sender_public_key_jwk: publicJwk(fort),
      ttl_seconds,
    });
  const { body } = await register(4_000_000_000);
  expect(Date.parse(body.expires_at) - client.now).toBe(30 * 86_400_000);
  expect((await register(0)).status).toBe(400);
});

describe("a wake", () => {
  it("needs an Idempotency-Key", async () => {
    const { wakeToken } = await grant();
    for (const key of ["", "a b", "a".repeat(256)]) {
      const headers = { "Idempotency-Key": key };
      expect((await client.wake(wakeToken, { headers })).status).toBe(400);
    }
  });

  it("isn't gone if the token was rotated during the send", async () => {
    const { credential, wakeToken } = await grant();
    const rotation = await client.beginRotation(credential, "token-new");
    fcm.onSend = async () => {
      await client.manage(credential, "/v1/token-rotations/complete", rotation);
      return { kind: "unregistered" };
    };
    const headers = { "Idempotency-Key": "a" };
    expect((await client.wake(wakeToken, { headers })).status).toBe(503);
    const retry = await client.wake(wakeToken, { headers });
    expect(retry.status).toBe(202);
    expect(retry.sent[0]?.providerToken).toBe("token-new");
  });

  it("isn't sent twice while the first attempt is open", async () => {
    const { wakeToken } = await grant();
    const headers = { "Idempotency-Key": "a" };
    let second: Answer | undefined;
    fcm.onSend = async () => {
      second = await client.wake(wakeToken, { headers });
      return { kind: "accepted" };
    };
    expect((await client.wake(wakeToken, { headers })).status).toBe(202);
    expect([second?.status, second?.sent]).toEqual([503, []]);
    expect((await client.wake(wakeToken, { headers })).status).toBe(200);
  });

  it.each([
    ["the provider refuses the relay", async () => ({ kind: "misconfigured" })],
    ["the send throws", () => Promise.reject(new TypeError("secret"))],
  ] as [string, () => Promise<PushResult>][])(
    "can be retried when %s",
    async (_, onSend) => {
      const { wakeToken } = await grant();
      const headers = { "Idempotency-Key": "a" };
      fcm.onSend = onSend;
      expect((await client.wake(wakeToken, { headers })).status).toBe(500);
      expect(events).toMatchObject([{ route: "/v1/wake" }]);
      expect(JSON.stringify(events)).not.toContain("secret");
      expect((await client.wake(wakeToken, { headers })).status).toBe(202);
    },
  );

  it("loses its high priority beyond the quota, and isn't refused", async () => {
    const { wakeToken } = await grant();
    quotas = { "wake-target-high": { limit: 1, windowSeconds: 60 } };
    const urgencies = [];
    for (const urgency of ["HIGH", "HIGH", "NORMAL"]) {
      const { sent } = await client.wake(wakeToken, {
        body: { urgency: `WAKE_URGENCY_${urgency}` },
      });
      urgencies.push(sent[0]?.urgency);
    }
    expect(urgencies).toEqual(["high", "normal", "normal"]);
  });

  it.each([
    "wake-address",
    "wake-sender",
    "wake-registration",
    "wake-target",
    "wake-total",
  ] as const)("is limited by %s, and can be retried", async (name) => {
    const { wakeToken } = await grant();
    const headers = { "Idempotency-Key": "a" };
    quotas = { [name]: { limit: 0, windowSeconds: 30 } };
    const limited = await client.wake(wakeToken, { headers });
    expect([limited.status, limited.sent]).toEqual([429, []]);
    expect(limited.headers.get("Retry-After")).toBe("30");
    quotas = {};
    expect((await client.wake(wakeToken, { headers })).status).toBe(202);
  });

  it("counts for the target whatever sender it has", async () => {
    const token = `token-${randomUUID()}`;
    quotas = { "wake-target": { limit: 1, windowSeconds: 60 } };
    const statuses = [];
    for (let i = 0; i < 2; i += 1) {
      const { credential } = await client.enroll(token);
      const { wakeToken } = await client.register(credential);
      statuses.push((await client.wake(wakeToken)).status);
    }
    expect(statuses).toEqual([202, 429]);
  });
});

it.each(["manage-address", "challenge-address", "challenge-total"] as const)(
  "limits enrollments by %s",
  async (name) => {
    quotas = { [name]: { limit: 0, windowSeconds: 30 } };
    const body = { provider: "PUSH_PROVIDER_FCM", provider_token: "token" };
    expect((await begin(body)).status).toBe(429);
  },
);
