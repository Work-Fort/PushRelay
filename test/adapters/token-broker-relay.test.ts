import { beforeEach, describe, expect, it } from "vitest";
import { readFcmBrokerConfig } from "../../src/adapters/fcm/config.js";
import { FcmSender } from "../../src/adapters/fcm/fcm-sender.js";
import { TokenBroker } from "../../src/adapters/fcm/token-broker.js";
import { TokenCoordinator } from "../../src/adapters/fcm/token-coordinator.js";
import { TokenGrants } from "../../src/adapters/fcm/token-grants.js";
import {
  FakeApnsProvider,
  ManualClock,
  MemoryRateLimiter,
  MemoryStore,
} from "../../src/adapters/memory/index.js";
import {
  createRelayHandler,
  type RelayEvent,
  type ShardChange,
  type ShardStorePort,
  type StorePort,
} from "../../src/core/index.js";
import { TokenErrorCode } from "../../src/gen/workfort/pushrelay/token/v1/token_pb.js";
import { FakeGoogle, fcmAnswer } from "../support/fake-google.js";
import {
  brokerError,
  brokerSettings,
  drainMillis,
  FakeTokenBroker,
  type CallerKeyId,
} from "../support/fake-token-broker.js";
import { openBox } from "../support/keyrings.js";
import { Client, createProof, type Answer } from "../support/test-relay.js";

const origin = "https://relay.example.com";
const minute = 60_000;

let clock: ManualClock;
let broker: FakeTokenBroker;
let google: FakeGoogle;
/** What FCM got, as its Authorization headers. */
let used: string[];
let events: RelayEvent[];
/** Runs once, when a relay has begun this change and not saved it yet. */
let beforeSaving: { name: ShardChange; run: () => void } | undefined;
/** Runs once, when a change is saved and not confirmed yet. */
let afterSaving: { name: ShardChange; run: () => void } | undefined;

const hooked = (store: StorePort): StorePort => ({
  forShard: (shard, permission) =>
    new Proxy(store.forShard(shard, permission), {
      get: (target, name: ShardChange) => async (...input: unknown[]) => {
        const before = beforeSaving;
        if (before?.name === name) {
          beforeSaving = undefined;
          before.run();
        }
        const method = target[name] as (...input: unknown[]) => unknown;
        const result = await method.apply(target, input);
        const after = afterSaving;
        if (after?.name === name) {
          afterSaving = undefined;
          after.run();
        }
        return result;
      },
    }) as ShardStorePort,
});

/** A deployment of the relay. Starting it again forgets what was in memory. */
async function deploy(kid: CallerKeyId, store: StorePort = new MemoryStore(clock)) {
  const start = async (standby: boolean) => {
    const { projectId, androidPackage, broker: config } = readFcmBrokerConfig(
      brokerSettings(kid),
    );
    const report = (event: RelayEvent) => void events.push(event);
    const grants = new TokenGrants(
      projectId,
      new TokenCoordinator(
        new TokenBroker(config, clock, broker.fetch),
        clock,
        { report },
      ),
      clock,
    );
    return createRelayHandler({
      origin,
      store: hooked(store),
      fcm: new FcmSender({
        accessTokens: grants,
        androidPackage,
        clock,
        fetch: (request) => {
          used.push(request.headers.get("Authorization") ?? "");
          return google.fetch(request);
        },
      }),
      permission: grants,
      standby,
      apns: new FakeApnsProvider(),
      clock,
      rateLimiter: new MemoryRateLimiter(clock),
      secretBox: await openBox("k1"),
      events: { report },
      clientAddress: () => null,
    });
  };
  let handle = await start(false);
  const client = new Client({
    origin,
    store,
    call: async ({ path, headers = {}, body }): Promise<Answer> => {
      const before = google.sent.length;
      const response = await handle(
        new Request(origin + path, {
          method: "POST",
          headers,
          body: JSON.stringify(body ?? {}),
        }),
      );
      const text = await response.text();
      return {
        status: response.status,
        headers: response.headers,
        body: text ? JSON.parse(text) : undefined,
        sent: google.sent.slice(before),
      };
    },
    authorize: () => Promise.reject(new Error("not used")),
  });
  // Proofs are made at the time of the clock.
  Object.defineProperty(client, "now", { get: () => clock.now() });
  return {
    client,
    store,
    restart: async ({ standby = false } = {}) => {
      handle = await start(standby);
    },
  };
}
type Deployment = Awaited<ReturnType<typeof deploy>>;

async function enrollAndRegister({ client }: Deployment) {
  const { credential } = await client.enroll();
  return { credential, ...(await client.register(credential)) };
}
type Enrolled = Awaited<ReturnType<typeof enrollAndRegister>>;

const beginEnrollment = ({ client }: Deployment) =>
  client.call("/v1/enrollments", {
    provider: "PUSH_PROVIDER_FCM",
    provider_token: "another-token",
  });

/** Every request that changes something, with what is valid for it. */
async function allChanges(relay: Deployment, enrolled: Enrolled) {
  const { client } = relay;
  const { credential, registrationId, wakeToken } = enrolled;
  const enrollment = await client.beginEnrollment();
  const rotation = await client.beginRotation(credential);
  return {
    "begin enrollment": () => beginEnrollment(relay),
    "complete enrollment": () =>
      client.call("/v1/enrollments/complete", enrollment),
    "begin rotation": () =>
      client.manage(credential, "/v1/token-rotations", {
        provider_token: "another-token",
      }),
    "complete rotation": () =>
      client.manage(credential, "/v1/token-rotations/complete", rotation),
    register: () =>
      client.manage(credential, "/v1/registrations", {
        sender_public_key_jwk: publicKey,
      }),
    wake: () => client.wake(wakeToken),
    "revoke registration": () =>
      client.manage(credential, "/v1/registrations/revoke", {
        registration_id: registrationId,
      }),
    "revoke device": () => client.manage(credential, "/v1/device/revoke"),
  };
}
const publicKey = {
  kty: "OKP",
  crv: "Ed25519",
  x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
};

const expectRetry = (answer: Answer) => {
  expect(answer.status).toBe(503);
  expect(answer.body).toMatchObject({ code: "provider_unavailable" });
};

beforeEach(() => {
  clock = new ManualClock();
  broker = new FakeTokenBroker(() => clock.now());
  google = new FakeGoogle(null);
  google.accepts = (token) => broker.accepts(token);
  used = [];
  events = [];
  beforeSaving = undefined;
  afterSaving = undefined;
});

const answerAlways = (answer: () => Response | Promise<Response>) =>
  void broker.answers.push(...Array.from({ length: 20 }, () => answer));

/** Ways in which the broker gives nothing, with the Retry-After of a wake. */
const outages: [string, () => void, string | null][] = [
  [
    "unreachable",
    () => answerAlways(() => Promise.reject(new TypeError("hidden"))),
    null,
  ],
  [
    "cold",
    () => answerAlways(() => new Response("hidden", { status: 503 })),
    null,
  ],
  [
    "limiting",
    () => answerAlways(() => brokerError(TokenErrorCode.SLOW_DOWN, 17)),
    "17",
  ],
  ["active for neither side", () => broker.drain(), null],
];

describe("while the token broker gives nothing", () => {
  describe.each(outages)("because it is %s", (_name, breakBroker, retryAfter) => {
    // With the permission of before, which has ended, and with none at all.
    describe.each(["expired", "restarted"])("to a relay that is %s", (state) => {
      let relay: Deployment;
      let enrolled: Enrolled;
      let changes: Awaited<ReturnType<typeof allChanges>>;
      let sent: number;
      beforeEach(async () => {
        broker.permissionSeconds = 60;
        relay = await deploy("w1");
        enrolled = await enrollAndRegister(relay);
        changes = await allChanges(relay, enrolled);
        sent = google.sent.length;
        breakBroker();
        clock.advance(minute);
        if (state === "restarted") await relay.restart();
      });

      it("RevokeDeviceAndRegistrationSucceedWhenTokenBrokerDown", async () => {
        const { credential, wakeToken } = enrolled;
        const other = await relay.client.register(credential);
        const asked = broker.requests.length;
        expect((await changes["revoke registration"]()).status).toBe(204);
        expect(broker.requests).toHaveLength(asked);

        // Durably: also for the relay after the outage.
        const restored = await deploy("w1", relay.store);
        expect((await changes["revoke device"]()).status).toBe(204);
        expect(broker.requests).toHaveLength(asked);
        broker.answers.length = 0;
        broker.active = "worker";
        for (const token of [wakeToken, other.wakeToken]) {
          expect((await restored.client.wake(token)).status).toBe(401);
        }
        const again = await restored.client.manage(
          credential,
          "/v1/registrations",
        );
        expect(again.status).toBe(401);
        expect(google.sent).toHaveLength(sent);
      });

      it("CreateRegistrationAndCompletionsSucceedWhenTokenBrokerDown", async () => {
        const asked = broker.requests.length;
        expect((await changes.register()).status).toBe(201);
        const enrollment = await changes["complete enrollment"]();
        expect(enrollment.status).toBe(200);
        const { device_credential: credential } = enrollment.body;
        expect((await relay.client.register(credential)).wakeToken).toBeTruthy();
        const rotation = await changes["complete rotation"]();
        expect(rotation.status).toBe(200);
        expect(rotation.body.provider_generation).toBeTruthy();
        expect(broker.requests).toHaveLength(asked);
      });

      it("WakeFailsClosed503WhenTokenBrokerUnavailable", async () => {
        const { client } = relay;
        const wakeUrl = `${origin}/v1/wake`;
        const headers = {
          DPoP: createProof(enrolled.wakeToken, wakeUrl, clock.now()),
          "Idempotency-Key": "the-same",
        };
        const failed = await client.wake(enrolled.wakeToken, { headers });
        expectRetry(failed);
        expect(failed.headers.get("Retry-After")).toBe(retryAfter);
        // Also "retry" and not "unknown" for what another deployment may know.
        expectRetry(await client.wake("pr1_00_unknown"));
        expect(google.sent).toHaveLength(sent);

        // Neither the proof nor the device was used up.
        clock.advance(20_000);
        broker.answers.length = 0;
        broker.active = "worker";
        const retried = await client.wake(enrolled.wakeToken, { headers });
        expect(retried.status).toBe(202);
        expect(google.sent).toHaveLength(sent + 1);
      });

      it("challenges can't be sent, which is all that needs a token", async () => {
        expectRetry(await changes["begin enrollment"]());
        expectRetry(await changes["begin rotation"]());
        expect(google.sent).toHaveLength(sent);
      });
    });
  });

  it("a challenge passes on when to try again", async () => {
    const relay = await deploy("w1");
    broker.answers.push(() => brokerError(TokenErrorCode.SLOW_DOWN, 17));
    const answer = await beginEnrollment(relay);
    expectRetry(answer);
    expect(answer.headers.get("Retry-After")).toBe("17");
  });
});

describe("in standby", () => {
  it("StandbyModeFencesEnrollmentsAndRegistrationsWhileAllowingRevokes", async () => {
    const relay = await deploy("w1");
    const enrolled = await enrollAndRegister(relay);
    const changes = await allChanges(relay, enrolled);
    const sent = google.sent.length;
    const asked = broker.requests.length;
    const {
      "revoke registration": revokeRegistration,
      "revoke device": revokeDevice,
      ...fenced
    } = changes;

    await relay.restart({ standby: true });
    for (const change of Object.values(fenced)) expectRetry(await change());
    expect(google.sent).toHaveLength(sent);
    expect(broker.requests).toHaveLength(asked);
    // Nothing was used up.
    await relay.restart({ standby: false });
    for (const name of ["complete enrollment", "register", "wake"] as const) {
      expect((await fenced[name]()).status).toBeLessThan(300);
    }

    await relay.restart({ standby: true });
    expect((await revokeRegistration()).status).toBe(204);
    expect((await revokeDevice()).status).toBe(204);
    await relay.restart({ standby: false });
    expect((await fenced.wake()).status).toBe(401);
    expect((await fenced.register()).status).toBe(401);
  });
});

describe("a permission that ends during a wake", () => {
  const saves: ShardChange[] = ["claimProof", "beginWake", "finishWake"];

  it.each(saves)("isn't saved by a late %s", async (name) => {
    broker.permissionSeconds = 60;
    const relay = await deploy("w1");
    const { wakeToken } = await enrollAndRegister(relay);
    beforeSaving = { name, run: () => clock.advance(minute) };
    expectRetry(await relay.client.wake(wakeToken));
    expect(beforeSaving).toBeUndefined();
    // As if it had never been asked for.
    clock.advance(minute);
    expect((await relay.client.wake(wakeToken)).status).toBe(202);
  });

  it.each(saves)("isn't confirmed after a late %s", async (name) => {
    broker.permissionSeconds = 60;
    const relay = await deploy("w1");
    const { wakeToken } = await enrollAndRegister(relay);
    afterSaving = { name, run: () => clock.advance(minute) };
    expectRetry(await relay.client.wake(wakeToken));
    expect(afterSaving).toBeUndefined();
  });

  it("no device is marked as gone", async () => {
    broker.permissionSeconds = 60;
    const relay = await deploy("w1");
    const { wakeToken } = await enrollAndRegister(relay);
    google.sendAnswers.push(() => fcmAnswer({ kind: "unregistered" }));
    beforeSaving = {
      name: "markProviderGone",
      run: () => clock.advance(minute),
    };
    expectRetry(await relay.client.wake(wakeToken));
    expect((await relay.client.wake(wakeToken)).status).toBe(202);
  });
});

describe("a wake", () => {
  let relay: Deployment;
  let wakeToken: string;
  beforeEach(async () => {
    relay = await deploy("w1");
    ({ wakeToken } = await enrollAndRegister(relay));
    used = [];
  });

  it("gets one new token when FCM refuses the current one", async () => {
    broker.revoke("broker-token-1-1");
    expect((await relay.client.wake(wakeToken)).status).toBe(202);
    expect(used).toEqual(["Bearer broker-token-1-1", "Bearer broker-token-1-2"]);
    expect(broker.requests.map((r) => r.refreshRejected)).toEqual([false, true]);
  });

  it("forces no second one, and leaves the device as it is", async () => {
    google.accepts = () => false;
    expect((await relay.client.wake(wakeToken)).status).toBe(500);
    expect(broker.requests).toHaveLength(2);
    // The next one may, but has to wait for the broker's minute.
    const limited = await relay.client.wake(wakeToken);
    expectRetry(limited);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect(broker.requests).toHaveLength(3);
    expect(used).toHaveLength(2);
    google.accepts = (token) => broker.accepts(token);
    clock.advance(minute);
    expect((await relay.client.wake(wakeToken)).status).toBe(202);
  });

  it.each([
    ["not_authenticated", () => brokerError(TokenErrorCode.NOT_AUTHENTICATED), null],
    ["not_active", () => brokerError(TokenErrorCode.NOT_ACTIVE), null],
    ["slow_down", () => brokerError(TokenErrorCode.SLOW_DOWN, 17), "17"],
    ["unavailable", () => brokerError(TokenErrorCode.UNAVAILABLE), null],
    ["unavailable", () => new Response("hidden", { status: 503 }), null],
    ["unreachable", () => Promise.reject(new TypeError("hidden")), null],
    [
      "redirect_refused",
      () => Response.redirect("https://other.example.com/", 302),
      null,
    ],
  ])("waits for the broker while it is %s", async (reason, answer, retryAfter) => {
    clock.advance(60 * minute);
    broker.answers.push(answer);
    const failed = await relay.client.wake(wakeToken);
    expectRetry(failed);
    expect(failed.headers.get("Retry-After")).toBe(retryAfter);
    expect(used).toEqual([]);
    expect(events).toEqual([{ type: "token_broker_failed", reason }]);
    clock.advance(20_000);
    const { status, sent } = await relay.client.wake(wakeToken);
    // Once: nothing was queued.
    expect([status, sent.length]).toEqual([202, 1]);
  });

  it("begins no other step after its time is over", async () => {
    google.sendAnswers.push(() => {
      clock.advance(31_000);
      return Response.json({}, { status: 401 });
    });
    expectRetry(await relay.client.wake(wakeToken));
    expect(used).toHaveLength(1);
    expect(broker.requests).toHaveLength(1);
    expect((await relay.client.wake(wakeToken)).status).toBe(202);
  });
});

describe("a move to another deployment without an export", () => {
  it("leaves nothing to the old one, also when it comes back", async () => {
    const old = await deploy("w1");
    const next = await deploy("h1");
    const before = await enrollAndRegister(old);

    // While it drains, the old one may still act with what it has.
    broker.drain();
    expect((await old.client.wake(before.wakeToken)).status).toBe(202);
    expectRetry(await beginEnrollment(next));
    expect(() => broker.activate("container")).toThrow();

    clock.advance(60 * minute);
    // Now everything of the old turn has ended.
    expectRetry(await old.client.wake(before.wakeToken));
    clock.advance(drainMillis - 60 * minute);
    broker.activate("container");
    const after = await enrollAndRegister(next);
    expect((await next.client.wake(after.wakeToken)).status).toBe(202);
    expect(used.at(-1)).toBe("Bearer broker-token-3-2");

    // Clients whose DNS still has the old one: "retry", for old and new secrets.
    used = [];
    for (const restarted of [false, true]) {
      if (restarted) await old.restart();
      clock.advance(minute);
      for (const { wakeToken } of [before, after]) {
        expectRetry(await old.client.wake(wakeToken));
      }
      expectRetry(await beginEnrollment(old));
    }
    // An older version of it, whose key was removed since.
    broker.callers.delete("w1");
    await old.restart();
    clock.advance(minute);
    expectRetry(await old.client.wake(before.wakeToken));
    expect(events.at(-1)).toMatchObject({ reason: "not_authenticated" });
    expect(used).toEqual([]);
    expect((await next.client.wake(after.wakeToken)).status).toBe(202);

    // What the old one knows can still be revoked there.
    const revoked = await old.client.manage(
      before.credential,
      "/v1/device/revoke",
    );
    expect(revoked.status).toBe(204);
  });

  it("uses no token of an earlier turn after moving back", async () => {
    const old = await deploy("w1");
    const { wakeToken } = await enrollAndRegister(old);
    for (const side of ["container", "worker"] as const) {
      broker.drain();
      clock.advance(drainMillis);
      broker.activate(side);
    }
    used = [];
    expect((await old.client.wake(wakeToken)).status).toBe(202);
    expect(used).toEqual(["Bearer broker-token-5-2"]);
  });
});
