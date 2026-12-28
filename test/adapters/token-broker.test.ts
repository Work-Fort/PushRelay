import { beforeEach, describe, expect, it } from "vitest";
import {
  readFcmBrokerConfig,
  usesTokenBroker,
} from "../../src/adapters/fcm/config.js";
import { TokenBroker } from "../../src/adapters/fcm/token-broker.js";
import { TokenCoordinator } from "../../src/adapters/fcm/token-coordinator.js";
import { TokenGrants } from "../../src/adapters/fcm/token-grants.js";
import type { TokenResult } from "../../src/adapters/fcm/token-source.js";
import { ManualClock } from "../../src/adapters/memory/index.js";
import {
  ConfigurationError,
  type Fetch,
  type RelayEvent,
} from "../../src/core/index.js";
import { TokenErrorCode } from "../../src/gen/workfort/pushrelay/token/v1/token_pb.js";
import {
  brokerError,
  brokerSettings,
  callerKeyring,
  FakeTokenBroker,
  type CallerKeyId,
} from "../support/fake-token-broker.js";

const minute = 60_000;
let clock: ManualClock;
let service: FakeTokenBroker;

const clientOf = (
  fetch: Fetch = service.fetch,
  ids: [CallerKeyId, ...CallerKeyId[]] = ["w1"],
  now = () => clock.now(),
) =>
  new TokenBroker(
    readFcmBrokerConfig(brokerSettings(...ids)).broker,
    { now },
    fetch,
  );
const ask = (client: TokenBroker, refreshRejected = false) =>
  client.request({ refreshRejected }, AbortSignal.timeout(5_000));
const reasonOf = (result: TokenResult) =>
  result.kind === "unavailable" ? result.reason : result.kind;

beforeEach(() => {
  clock = new ManualClock();
  service = new FakeTokenBroker(() => clock.now());
});

describe("a token request", () => {
  it("gets a token, its end, the turn and the permission", async () => {
    service.permissionSeconds = 600;
    expect(await ask(clientOf())).toEqual({
      kind: "granted",
      grant: {
        accessToken: "broker-token-1-1",
        expiresAt: clock.now() + 60 * minute,
        turn: 1n,
        permissionExpiresAt: clock.now() + 10 * minute,
      },
    });
  });

  it("never has the key, and is new each time", async () => {
    const seen: string[] = [];
    const client = clientOf(async (request) => {
      expect(request.headers.get("Cache-Control")).toBe("no-store");
      seen.push(
        JSON.stringify([...request.headers]) + (await request.clone().text()),
      );
      return service.fetch(request);
    });
    await ask(client);
    await ask(client, true);
    expect(service.requests.map((r) => r.refreshRejected)).toEqual([false, true]);
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen.join()).not.toContain("AQEBAQEB");
  });

  it("works once", async () => {
    let copy: Request | undefined;
    await ask(
      clientOf((request) => {
        copy = request.clone();
        return service.fetch(request);
      }),
    );
    const replay = await service.fetch(copy as Request);
    expect(await replay.json()).toEqual({
      code: "TOKEN_ERROR_CODE_ALREADY_USED",
    });
  });

  it.each([
    ["path", (r: Request) => new Request(`${r.url}/other`, r)],
    ["query", (r: Request) => new Request(`${r.url}?a=1`, r)],
    ["body", (r: Request) => new Request(r, { body: '{"refresh_rejected":true}' })],
    ["unknown field", (r: Request) => new Request(r, { body: '{"scope":"x"}' })],
    ["size", (r: Request) => new Request(r, { body: " ".repeat(1025) })],
  ])("is refused with another %s", async (_, change) => {
    const client = clientOf((request) => service.fetch(change(request)));
    expect(reasonOf(await ask(client))).toBe("not_authenticated");
    expect(service.minted).toEqual([]);
  });

  it("is refused if it is old or from the future", async () => {
    const at = async (seconds: number) =>
      reasonOf(
        await ask(
          clientOf(service.fetch, ["w1"], () => clock.now() + seconds * 1000),
        ),
      );
    expect(await at(-60)).toBe("granted");
    expect(await at(-62)).toBe("too_old");
    expect(await at(5)).toBe("granted");
    expect(await at(7)).toBe("too_old");
  });

  it("is signed with the active key, and with no other after a refusal", async () => {
    service.callers.set("w2", "worker");
    expect(reasonOf(await ask(clientOf(service.fetch, ["w2", "w1"])))).toBe(
      "granted",
    );
    expect(service.requests.at(-1)?.kid).toBe("w2");
    // A rollback of the relay to a key that has been removed since.
    service.callers.delete("w1");
    expect(reasonOf(await ask(clientOf(service.fetch, ["w1", "w2"])))).toBe(
      "not_authenticated",
    );
    expect(service.requests).toHaveLength(1);
  });
});

describe("an answer of the broker", () => {
  const time = (offset: number) => new Date(clock.now() + offset).toISOString();
  const good = () => ({
    access_token: "hidden",
    expires_at: time(60 * minute),
    turn: "1",
    permission_expires_at: time(60 * minute),
  });

  it.each([
    ["no token", { access_token: undefined }],
    ["a token that is no header value", { access_token: "a\nb" }],
    ["no end", { expires_at: undefined }],
    ["an unreadable end", { expires_at: "soon" }],
    ["no end of the permission", { permission_expires_at: undefined }],
    ["no turn", { turn: undefined }],
    ["an unknown field", { scope: "hidden" }],
    ["an end in the past", () => ({ expires_at: time(0), permission_expires_at: time(0) })],
    ["a past permission", () => ({ permission_expires_at: time(0) })],
    ["a permission beyond the token", () => ({ permission_expires_at: time(61 * minute) })],
    ["a token for longer than an hour", () => ({ expires_at: time(62 * minute) })],
    ["too much text", { access_token: "a".repeat(17_000) }],
  ])("is refused with %s", async (_, change) => {
    const client = clientOf(async () =>
      Response.json({
        ...good(),
        ...(typeof change === "function" ? change() : change),
      }),
    );
    expect(await ask(client)).toEqual({
      kind: "unavailable",
      reason: "bad_answer",
    });
    expect(reasonOf(await ask(clientOf(async () => Response.json(good()))))).toBe(
      "granted",
    );
  });

  it.each([
    [TokenErrorCode.NOT_AUTHENTICATED, "not_authenticated"],
    [TokenErrorCode.ALREADY_USED, "already_used"],
    [TokenErrorCode.TOO_OLD, "too_old"],
    [TokenErrorCode.NOT_ACTIVE, "not_active"],
    [TokenErrorCode.SLOW_DOWN, "slow_down"],
    [TokenErrorCode.UNAVAILABLE, "unavailable"],
  ])("can be error %s", async (code, reason) => {
    service.answers.push(() => brokerError(code, 7));
    expect(await ask(clientOf())).toEqual({
      kind: "unavailable",
      reason,
      retryAfterSeconds: 7,
    });
  });

  it("isn't followed elsewhere, and can be missing", async () => {
    const urls: string[] = [];
    const redirecting = clientOf(async (request) => {
      urls.push(request.url);
      return new Response(null, {
        status: 307,
        headers: { Location: "https://other.example.com/" },
      });
    });
    expect(reasonOf(await ask(redirecting))).toBe("redirect_refused");
    expect(urls).toEqual(["https://token.example.com/v1/token"]);
    const failing = clientOf(async () => {
      throw new TypeError("hidden");
    });
    expect(await ask(failing)).toEqual({
      kind: "unavailable",
      reason: "unreachable",
    });
    const html = clientOf(async () => new Response("<html>", { status: 502 }));
    expect(reasonOf(await ask(html))).toBe("unavailable");
  });
});

describe("the settings", () => {
  const settings = brokerSettings("w1");

  it("ask for the broker with any one of them", () => {
    expect(usesTokenBroker({ FCM_SERVICE_ACCOUNT: "x" })).toBe(false);
    for (const [name, value] of Object.entries(settings)) {
      expect(usesTokenBroker({ [name]: value })).toBe(
        name !== "FCM_ANDROID_PACKAGE",
      );
    }
  });

  it.each([
    [{ FCM_SERVICE_ACCOUNT: "hidden" }],
    [{ FCM_TOKEN_BROKER_ORIGIN: undefined }],
    [{ FCM_TOKEN_BROKER_ORIGIN: "http://hidden.example.com" }],
    [{ FCM_TOKEN_BROKER_ORIGIN: "https://hidden.example.com/path" }],
    [{ FCM_TOKEN_BROKER_ORIGIN: "https://token.example.com?hidden" }],
    [{ FCM_TOKEN_BROKER_ENVIRONMENT: "" }],
    [{ FCM_TOKEN_BROKER_ENVIRONMENT: "hidden\nx" }],
    [{ FCM_PROJECT_ID: undefined }],
    [{ FCM_PROJECT_ID: "hidden/../x" }],
    [{ FCM_ANDROID_PACKAGE: undefined }],
    [{ FCM_TOKEN_BROKER_KEYS: undefined }],
    [{ FCM_TOKEN_BROKER_KEYS: "hidden" }],
    [{ FCM_TOKEN_BROKER_KEYS: '{"active":"hidden"}' }],
    [{ FCM_TOKEN_BROKER_KEYS: '{"active":"a","keys":{}}' }],
    [{ FCM_TOKEN_BROKER_KEYS: '{"active":"a","keys":{"a":"hidden"}}' }],
    [{ FCM_TOKEN_BROKER_KEYS: '{"active":"a","keys":{"a":"hidden!"}}' }],
    [{ FCM_TOKEN_BROKER_KEYS: '{"active":"a","keys":{"a":1}}' }],
    [{ FCM_TOKEN_BROKER_KEYS: callerKeyring("w1").replace('"w1"', '"hidden"') }],
    [{ FCM_TOKEN_BROKER_KEYS: callerKeyring("w1").replaceAll("w1", "hidden key") }],
    [{ FCM_TOKEN_BROKER_KEYS: callerKeyring("w1", "w2", "h1") }],
  ])("are refused with %j, without their values", (change) => {
    expect(readFcmBrokerConfig(settings).projectId).toBe("example-project");
    const read = () => readFcmBrokerConfig({ ...settings, ...change });
    expect(read).toThrow(ConfigurationError);
    expect(read).not.toThrow(/hidden|AQEB/);
  });
});

describe("the coordinator", () => {
  let events: RelayEvent[];
  let coordinator: TokenCoordinator;
  const createCoordinator = () =>
    new TokenCoordinator(clientOf(), clock, {
      report: (event) => events.push(event),
    });
  const tokenOf = (result: TokenResult) =>
    result.kind === "granted" ? result.grant.accessToken : result.reason;
  const burst = async (request: { refusedToken?: string } = {}) =>
    new Set(
      (
        await Promise.all(
          Array.from({ length: 50 }, () => coordinator.get(request)),
        )
      ).map(tokenOf),
    );

  beforeEach(() => {
    events = [];
    coordinator = createCoordinator();
    service.delayMillis = 5;
  });

  it("asks once for many callers, until 5 minutes before the end", async () => {
    expect(await burst()).toEqual(new Set(["broker-token-1-1"]));
    clock.advance(55 * minute - 1);
    expect(await burst()).toEqual(new Set(["broker-token-1-1"]));
    expect(service.requests).toHaveLength(1);
    clock.advance(1);
    expect(await burst()).toEqual(new Set(["broker-token-1-2"]));
    expect(service.requests).toHaveLength(2);
    expect(service.maxRunning).toBe(1);
  });

  it("forces one new token for many refusals of the same one", async () => {
    const refusedToken = tokenOf(await coordinator.get({}));
    expect(await burst({ refusedToken })).toEqual(new Set(["broker-token-1-2"]));
    // Late, from a caller that has waited for FCM.
    expect(tokenOf(await coordinator.get({ refusedToken }))).toBe(
      "broker-token-1-2",
    );
    expect(service.requests.map((r) => r.refreshRejected)).toEqual([false, true]);
  });

  it("forces one also if it remembers nothing", async () => {
    const refusedToken = tokenOf(await coordinator.get({}));
    coordinator = createCoordinator();
    expect(await burst({ refusedToken })).toEqual(new Set(["broker-token-1-2"]));
    expect(service.requests).toHaveLength(2);
  });

  it("asks again if a request that was running brings the refused token", async () => {
    const refusedToken = tokenOf(await coordinator.get({}));
    coordinator = createCoordinator();
    const [usual, ...others] = await Promise.all([
      coordinator.get({}),
      coordinator.get({ refusedToken }),
      coordinator.get({ refusedToken }),
    ]);
    expect(tokenOf(usual)).toBe(refusedToken);
    expect(others.map(tokenOf)).toEqual(["broker-token-1-2", "broker-token-1-2"]);
    expect(service.maxRunning).toBe(1);
    expect(service.requests.map((r) => r.refreshRejected)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("slows down as told, and then takes what another caller has forced", async () => {
    const refusedToken = tokenOf(await coordinator.get({}));
    const other = clientOf();
    await ask(other, true);
    const slow = await coordinator.get({ refusedToken });
    expect(slow).toMatchObject({ reason: "slow_down", retryAfterSeconds: 60 });
    clock.advance(20_000);
    expect(await coordinator.get({ refusedToken })).toMatchObject({
      retryAfterSeconds: 40,
    });
    const asked = service.requests.length;
    clock.advance(40_000);
    expect(tokenOf(await coordinator.get({ refusedToken }))).toBe(
      "broker-token-1-2",
    );
    expect(service.requests.slice(asked).map((r) => r.refreshRejected)).toEqual([
      false,
    ]);
  });

  it("pauses after a failure, and reports only its kind", async () => {
    service.answers.push(() => new Response("hidden", { status: 500 }));
    expect(await burst()).toEqual(new Set(["unavailable"]));
    expect(await burst()).toEqual(new Set(["unavailable"]));
    expect(service.requests).toHaveLength(1);
    clock.advance(1000);
    expect(await burst()).toEqual(new Set(["broker-token-1-1"]));
    expect(events).toEqual([
      { type: "token_broker_failed", reason: "unavailable" },
    ]);
  });

  it("refuses an earlier turn than it has seen", async () => {
    service.turn = 5n;
    await coordinator.get({});
    clock.advance(56 * minute);
    service.turn = 4n;
    expect(tokenOf(await coordinator.get({}))).toBe("older_turn");
  });
});

describe("the grants of a process", () => {
  it("keep a permission to its end, but not beyond", async () => {
    const grants = new TokenGrants("p", new TokenCoordinator(clientOf(), clock, {
      report: () => {},
    }), clock);
    const { expiresAt } = await grants.acquire();
    expect(expiresAt).toBe(clock.now() + 60 * minute);
    service.active = "neither";
    clock.advance(60 * minute - 1);
    expect(await grants.acquire()).toEqual({ expiresAt });
    // The token itself is too close to its end.
    expect(await grants.get(1000)).toEqual({ kind: "unavailable" });
    clock.advance(1);
    await expect(grants.acquire()).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });

  it("replace a token as soon as a later turn is known", async () => {
    const results = [
      ["old", 1n],
      ["new", 3n],
      ["old", 1n],
    ].map(([accessToken, turn]) => ({
      kind: "granted",
      grant: {
        accessToken,
        turn,
        expiresAt: clock.now() + 60 * minute,
        permissionExpiresAt: clock.now() + 60 * minute,
      },
    })) as TokenResult[];
    const source = { get: async () => results.shift() as TokenResult };
    const grants = new TokenGrants("p", source, clock);
    // Three requests at once, with the answer of the earlier turn arriving last.
    await Promise.all([grants.get(1000), grants.get(1000), grants.get(1000)]);
    expect(await grants.get(1000)).toMatchObject({ accessToken: "new" });
  });

  it("count a coordinator that fails or hangs as an outage", async () => {
    for (const get of [
      async () => {
        throw new Error("hidden");
      },
      () => new Promise<TokenResult>(() => {}),
    ]) {
      const grants = new TokenGrants("p", { get }, clock);
      expect(await grants.get(20)).toEqual({ kind: "unavailable" });
    }
  });
});
