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
import { Client, type Answer } from "../support/test-relay.js";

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
  const start = async () => {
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
      apns: new FakeApnsProvider(),
      clock,
      rateLimiter: new MemoryRateLimiter(clock),
      secretBox: await openBox("k1"),
      events: { report },
      clientAddress: () => null,
    });
  };
  let handle = await start();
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
    restart: async () => {
      handle = await start();
    },
  };
}
type Deployment = Awaited<ReturnType<typeof deploy>>;

async function enrollAndRegister({ client }: Deployment) {
  const { credential } = await client.enroll();
  return { credential, ...(await client.register(credential)) };
}
type Enrolled = Awaited<ReturnType<typeof enrollAndRegister>>;

/** Every request that changes something, with what is valid for it. */
async function allChanges({ client }: Deployment, enrolled: Enrolled) {
  const { credential, registrationId, wakeToken } = enrolled;
  const enrollment = await client.beginEnrollment();
  const rotation = await client.beginRotation(credential);
  return {
    "begin enrollment": () =>
      client.call("/v1/enrollments", {
        provider: "PUSH_PROVIDER_FCM",
        provider_token: "another-token",
      }),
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
type ChangeName = keyof Awaited<ReturnType<typeof allChanges>>;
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

describe("without a permission to act", () => {
  it("nothing changes, from the first request on", async () => {
    const relay = await deploy("w1");
    const changes = await allChanges(relay, await enrollAndRegister(relay));
    const sent = google.sent.length;
    broker.drain();
    await relay.restart();
    for (const change of Object.values(changes)) expectRetry(await change());
    // Also "retry" and not "unknown" for what another deployment may know.
    expectRetry(await relay.client.manage("pr1_00_unknown", "/v1/device/revoke"));
    expectRetry(await relay.client.wake("pr1_00_unknown"));
    expect(google.sent).toHaveLength(sent);

    // Nothing was lost or used up: in this order each is still possible.
    clock.advance(drainMillis);
    broker.activate("worker");
    const { "begin rotation": beginRotation, ...others } = changes;
    for (const [name, change] of Object.entries(others)) {
      // Both have ended with their five minutes.
      const ended = ["complete enrollment", "complete rotation"].includes(name);
      const { status } = await change();
      expect([name, status < 300]).toEqual([name, !ended]);
    }
    expect((await beginRotation()).status).toBe(401);
  });

  const saves: [ChangeName, ShardChange][] = [
    ["begin enrollment", "createPending"],
    ["complete enrollment", "completeEnrollment"],
    ["begin rotation", "createPending"],
    ["complete rotation", "completeRotation"],
    ["register", "createRegistration"],
    ["wake", "claimProof"],
    ["wake", "beginWake"],
    ["wake", "finishWake"],
    ["revoke registration", "revokeRegistration"],
    ["revoke device", "revokeDevice"],
  ];

  it.each(saves)("%s isn't saved by a late %s", async (name, method) => {
    broker.permissionSeconds = 60;
    const relay = await deploy("w1");
    const changes = await allChanges(relay, await enrollAndRegister(relay));
    beforeSaving = { name: method, run: () => clock.advance(minute) };
    expectRetry(await changes[name]());
    expect(beforeSaving).toBeUndefined();
    // As if it had never been asked for.
    clock.advance(minute);
    expect((await changes[name]()).status).toBeLessThan(300);
  });

  it.each(saves)("%s isn't confirmed after a late %s", async (name, method) => {
    broker.permissionSeconds = 60;
    const relay = await deploy("w1");
    const changes = await allChanges(relay, await enrollAndRegister(relay));
    afterSaving = { name: method, run: () => clock.advance(minute) };
    expectRetry(await changes[name]());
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
    expectRetry(await next.client.call("/v1/enrollments"));
    expect(() => broker.activate("container")).toThrow();

    clock.advance(60 * minute);
    // Now everything of the old turn has ended, for the token and the changes.
    for (const change of [
      () => old.client.wake(before.wakeToken),
      () => old.client.manage(before.credential, "/v1/device/revoke"),
    ]) {
      expectRetry(await change());
    }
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
      for (const { wakeToken, credential } of [before, after]) {
        expectRetry(await old.client.wake(wakeToken));
        expectRetry(await old.client.manage(credential, "/v1/device/revoke"));
      }
      expectRetry(await old.client.call("/v1/enrollments"));
    }
    // An older version of it, whose key was removed since.
    broker.callers.delete("w1");
    await old.restart();
    clock.advance(minute);
    expectRetry(await old.client.wake(before.wakeToken));
    expect(events.at(-1)).toMatchObject({ reason: "not_authenticated" });
    expect(used).toEqual([]);
    expect((await next.client.wake(after.wakeToken)).status).toBe(202);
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
