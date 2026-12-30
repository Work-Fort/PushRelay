import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFcmBrokerConfig } from "../../src/adapters/fcm/config.js";
import { TokenBroker } from "../../src/adapters/fcm/token-broker.js";
import { TokenCoordinator } from "../../src/adapters/fcm/token-coordinator.js";
import type { TokenResult } from "../../src/adapters/fcm/token-source.js";
import { ManualClock } from "../../src/adapters/memory/index.js";
import { readBrokerConfig } from "../../src/adapters/token-broker/config.js";
import type { BrokerEvent } from "../../src/adapters/token-broker/events.js";
import {
  startTokenBrokerServer,
  type TokenBrokerServer,
} from "../../src/adapters/token-broker/server.js";
import { ConfigurationError, type Fetch } from "../../src/core/index.js";
import {
  brokerServerSettings,
  callerKeysOf,
  FakeGoogleCloud,
  type Part,
} from "../support/fake-google-cloud.js";
import { brokerSettings, type CallerKeyId } from "../support/fake-token-broker.js";
import { eventOf, runMain, send } from "../support/node-process.js";

const minute = 60_000;
let clock: ManualClock;
let cloud: FakeGoogleCloud;
let events: BrokerEvent[];
let server: TokenBrokerServer;

async function start(change: Record<string, string> = {}): Promise<void> {
  await server?.stop();
  server = await startTokenBrokerServer(
    readBrokerConfig({
      ...brokerServerSettings,
      HOST: "127.0.0.1",
      PORT: "0",
      SHUTDOWN_GRACE_SECONDS: "5",
      ...change,
    }),
    { clock, fetch: cloud.fetch, report: (event) => events.push(event) },
  );
}

/** What a request of the relay's client is made of, to change it. */
interface Sent {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

const toServer =
  (change: (sent: Sent) => Partial<Sent> = () => ({})): Fetch =>
  async (request) => {
    const sent: Sent = {
      method: request.method,
      path: new URL(request.url).pathname,
      headers: {
        Host: new URL(request.url).host,
        Authorization: request.headers.get("Authorization") ?? "",
        "Content-Type": "application/json",
      },
      body: await request.text(),
    };
    const { path, ...init } = { ...sent, ...change(sent) };
    return send(server.port, path, init);
  };

/** The relay's own client. */
const clientOf = (
  id: CallerKeyId = "w1",
  fetch: Fetch = toServer(),
  offsetSeconds = 0,
  settings = {},
) =>
  new TokenBroker(
    readFcmBrokerConfig({ ...brokerSettings(id), ...settings }).broker,
    { now: () => clock.now() + offsetSeconds * 1000 },
    fetch,
  );
const ask = (client = clientOf(), refreshRejected = false) =>
  client.request({ refreshRejected }, AbortSignal.timeout(10_000));
const outcome = (result: TokenResult) =>
  result.kind === "granted" ? result.grant.accessToken : result.reason;

/** The raw answer to a request of the client, which may be changed. */
async function rawAnswer(
  change?: (sent: Sent) => Partial<Sent>,
  { id = "w1" as CallerKeyId, refreshRejected = false } = {},
): Promise<Response> {
  let answer: Response | undefined;
  const client = clientOf(id, async (request) => {
    answer = await toServer(change)(request);
    return answer.clone();
  });
  await ask(client, refreshRejected);
  return answer as Response;
}

const setState = (change: Record<string, unknown>) => {
  cloud.state = { ...(cloud.state as object), ...change };
};

beforeEach(async () => {
  clock = new ManualClock();
  cloud = new FakeGoogleCloud(() => clock.now());
  events = [];
  await start();
});

afterEach(async () => {
  expect(cloud.unexpected).toEqual([]);
  expect(JSON.stringify(events)).not.toMatch(
    /-token-\d|AQEB|AwMD|sig=|nonce=|hidden/,
  );
  await server.stop();
});

describe("a granted token", () => {
  it("is what the relay's client expects", async () => {
    expect(await ask()).toEqual({
      kind: "granted",
      grant: {
        accessToken: "sender-token-1",
        expiresAt: clock.now() + 60 * minute,
        turn: 1n,
        permissionExpiresAt: clock.now() + 60 * minute,
      },
    });
    expect(cloud.calls).toEqual([
      "metadata",
      "nonces",
      "active_side",
      "iam",
      "active_side",
    ]);
    expect(events).toEqual([
      {
        type: "token_granted",
        side: "worker",
        kid: "w1",
        turn: "1",
        refreshRejected: false,
      },
    ]);
  });

  it("can't be cached outside", async () => {
    const { status, headers } = await rawAnswer();
    expect(status).toBe(200);
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("is reused until 10 minutes before its end", async () => {
    await ask();
    clock.advance(50 * minute - 1);
    expect(outcome(await ask())).toBe("sender-token-1");
    clock.advance(1);
    expect(outcome(await ask())).toBe("sender-token-2");
  });

  it("never lasts more than an hour, also if Google's clock is ahead", async () => {
    cloud.tokenSeconds = 3630;
    expect(await ask()).toMatchObject({
      grant: { expiresAt: clock.now() + 60 * minute },
    });
  });

  it("works with the relay's coordinator, also after a refusal by FCM", async () => {
    const coordinator = new TokenCoordinator(clientOf(), clock, {
      report: () => {},
    });
    const refusedToken = outcome(await coordinator.get({}));
    const results = await Promise.all(
      Array.from({ length: 10 }, () => coordinator.get({ refusedToken })),
    );
    expect(new Set(results.map(outcome))).toEqual(new Set(["sender-token-2"]));
  });
});

describe("a caller", () => {
  const notAuthenticated = async (answer: Response) => {
    expect(answer.status).toBe(401);
    expect(await answer.json()).toEqual({
      code: "TOKEN_ERROR_CODE_NOT_AUTHENTICATED",
    });
    expect(answer.headers.get("Cache-Control")).toBe("no-store");
    expect(answer.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(cloud.calls).toEqual([]);
  };
  const authorization = (from: RegExp, to: string) => (sent: Sent) => {
    const before = sent.headers["Authorization"] ?? "";
    const after = before.replace(from, to);
    expect(after).not.toBe(before);
    return { headers: { ...sent.headers, Authorization: after } };
  };

  it.each<[string, (sent: Sent) => Partial<Sent>]>([
    ["no credentials", () => ({ headers: { Host: "a" } })],
    ["another scheme", authorization(/^\S+/, "Bearer")],
    ["another version", authorization(/v=1/, "v=2")],
    ["an unknown key", authorization(/kid=w1/, "kid=w9")],
    ["the ID of another key", authorization(/kid=w1/, "kid=h1")],
    ["another time", authorization(/ts=\d/, "ts=2")],
    ["another nonce", authorization(/nonce=.{4}/, "nonce=AAAA")],
    ["a short nonce", authorization(/nonce=.{4}/, "nonce=")],
    ["another signature", authorization(/sig=.{8}/, "sig=AAAAAAAA")],
    ["something after the signature", authorization(/$/, ",a=b")],
    ["another method", () => ({ method: "PUT" })],
    ["GET", () => ({ method: "GET", body: "" })],
    ["another path", () => ({ path: "/v1/tokens" })],
    ["a path that only normalizes to it", () => ({ path: "/v1/../v1/token" })],
    ["an encoded path", () => ({ path: "/v1/%74oken" })],
    ["a query", () => ({ path: "/v1/token?a=1" })],
    ["an empty query", () => ({ path: "/v1/token?" })],
    ["a whole URL", () => ({ path: "http://a/v1/token" })],
    ["a query for the health", () => ({ method: "GET", path: "/healthz?a", body: "" })],
    ["another body", () => ({ body: '{"refresh_rejected":true}' })],
    ["too long a body", () => ({ body: " ".repeat(1025) })],
  ])("isn't told why it is refused with %s", async (_, change) => {
    await notAuthenticated(await rawAnswer(change));
    expect(events).toEqual([
      { type: "token_refused", code: "not_authenticated" },
    ]);
  });

  it("is refused with two credentials, or without a Host", async () => {
    let raw = "";
    await rawAnswer((sent) => {
      const line = `Authorization: ${sent.headers["Authorization"]}\r\n`;
      raw = `POST /v1/token HTTP/1.1\r\nHost: a\r\n${line}${line}Content-Length: 2\r\nConnection: close\r\n\r\n{}`;
      return { path: "/" };
    });
    for (const text of [raw, "POST /v1/token HTTP/1.1\r\nConnection: close\r\n\r\n"]) {
      const answer = await exchange(text);
      expect(answer).toMatch(/^HTTP\/1\.1 401 /);
      expect(answer).toContain('{"code":"TOKEN_ERROR_CODE_NOT_AUTHENTICATED"}');
    }
    const answer = await exchange("nonsense\r\n\r\n");
    expect(answer).toMatch(/^HTTP\/1\.1 400 [^]*no-store[^]*nosniff/);
  });

  it("is refused if signed for another environment", async () => {
    const client = clientOf("w1", toServer(), 0, {
      FCM_TOKEN_BROKER_ENVIRONMENT: "other",
    });
    expect(outcome(await ask(client))).toBe("not_authenticated");
    expect(cloud.calls).toEqual([]);
  });

  it("is refused with an unknown field, although it is signed", async () => {
    // Signs what it sends, unlike a body that is changed on the way.
    const { signedBytes, importCallerKey } = await import(
      "../../src/adapters/fcm/token-protocol.js"
    );
    const { toBase64Url, fromBase64Url } = await import(
      "../../src/core/crypto/encoding.js"
    );
    const signed = async (body: string) => {
      const time = String(clock.now() / 1000);
      const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
      const signature = await crypto.subtle.sign(
        "HMAC",
        await importCallerKey(fromBase64Url("AQEB".repeat(16)), "sign"),
        await signedBytes({
          environment: "test",
          kid: "w1",
          time,
          nonce,
          body: new TextEncoder().encode(body),
        }),
      );
      const Authorization = `PushRelay-HMAC-SHA384 v=1,kid=w1,ts=${time},nonce=${nonce},sig=${toBase64Url(new Uint8Array(signature))}`;
      return send(server.port, "/v1/token", {
        method: "POST",
        headers: { Host: "a", Authorization },
        body,
      });
    };
    for (const body of ['{"scope":"hidden"}', "", "[]", '{"refresh_rejected":1}']) {
      await notAuthenticated(await signed(body));
    }
    expect((await signed(`{}${" ".repeat(1022)}`)).status).toBe(200);
  });

  it("can't change anything with forwarding headers", async () => {
    const forwarded = {
      Forwarded: "for=10.0.0.1;host=hidden;proto=http",
      "X-Forwarded-For": "127.0.0.1",
      "X-Forwarded-Host": "hidden",
      "X-Forwarded-Proto": "http",
      "X-Original-URL": "/healthz",
      "X-HTTP-Method-Override": "GET",
    };
    const add = (sent: Sent) => ({ headers: { ...sent.headers, ...forwarded } });
    expect((await rawAnswer(add)).status).toBe(200);
    expect(
      (await rawAnswer((sent) => ({ ...add(sent), path: "/v1/other" }))).status,
    ).toBe(401);
  });

  it("may rotate its key, and the old one ends when it is removed", async () => {
    await start({
      TOKEN_BROKER_CALLER_KEYS: callerKeysOf({
        worker: { w1: "AQEB", w2: "AgIC" },
      }),
    });
    expect(outcome(await ask(clientOf("w1")))).toBe("sender-token-1");
    expect(outcome(await ask(clientOf("w2")))).toBe("sender-token-1");
    await start({
      TOKEN_BROKER_CALLER_KEYS: callerKeysOf({ worker: { w2: "AgIC" } }),
    });
    expect(outcome(await ask(clientOf("w1")))).toBe("not_authenticated");
    expect(outcome(await ask(clientOf("w2")))).toBe("sender-token-2");
  });

  it("has to sign within 60 seconds before and 5 after", async () => {
    const at = async (seconds: number) =>
      outcome(await ask(clientOf("w1", toServer(), seconds)));
    expect(await at(-60)).toBe("sender-token-1");
    expect(await at(5)).toBe("sender-token-1");
    const { length } = cloud.calls;
    expect(await at(-61)).toBe("too_old");
    expect(await at(6)).toBe("too_old");
    expect(cloud.calls).toHaveLength(length);
  });
});

describe("a replay", () => {
  it("is refused, also if both arrive at once or after a restart", async () => {
    let copy: Request | undefined;
    const twice = clientOf("w1", async (request) => {
      copy = request.clone();
      const answers = await Promise.all([
        toServer()(request.clone()),
        toServer()(request.clone()),
      ]);
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
      return answers.find(({ status }) => status === 200) as Response;
    });
    expect(outcome(await ask(twice))).toBe("sender-token-1");
    await start();
    const late = await toServer()(copy as Request);
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ code: "TOKEN_ERROR_CODE_ALREADY_USED" });
    expect(cloud.minted).toHaveLength(1);
  });
});

describe("a forced refresh", () => {
  it("gets another token once in a minute, for all callers and instances", async () => {
    clock.advance(12_300);
    await ask();
    expect(outcome(await ask(clientOf(), true))).toBe("sender-token-2");
    await start();
    const second = await rawAnswer(undefined, { refreshRejected: true });
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe("48");
    expect(await second.json()).toEqual({
      code: "TOKEN_ERROR_CODE_SLOW_DOWN",
      retry_after_seconds: 48,
    });
    clock.advance(47_700);
    expect(outcome(await ask(clientOf(), true))).toBe("sender-token-3");
  });

  it("can't be used up by a side that isn't active", async () => {
    expect(outcome(await ask(clientOf("h1"), true))).toBe("not_active");
    expect(outcome(await ask(clientOf(), true))).toBe("sender-token-1");
  });

  it("never brings the refused token back if Google fails", async () => {
    await ask();
    cloud.instead.iam = () => new Response("hidden", { status: 500 });
    expect(outcome(await ask(clientOf(), true))).toBe("unavailable");
    expect(outcome(await ask())).toBe("unavailable");
    delete cloud.instead.iam;
    expect(outcome(await ask())).toBe("sender-token-2");
  });
});

describe("the active side", () => {
  it.each([
    ["nobody", { active: "neither" }],
    ["another side", { active: "container" }],
    ["one that has to wait", { earliest_activation_at: "2030-01-01T00:00:00.001Z" }],
    ["one that has to wait, with an offset", { earliest_activation_at: "2030-01-01T00:00:00-01:00" }],
  ])("can be %s, and then no token is made", async (_, state) => {
    setState(state);
    const answer = await rawAnswer();
    expect(answer.status).toBe(403);
    expect(await answer.json()).toEqual({ code: "TOKEN_ERROR_CODE_NOT_ACTIVE" });
    expect(cloud.minted).toEqual([]);
  });

  it("begins at its time", async () => {
    setState({ earliest_activation_at: "2030-01-01T00:01:00Z" });
    expect(outcome(await ask())).toBe("not_active");
    clock.advance(minute);
    expect(outcome(await ask())).toBe("sender-token-1");
  });

  it("gets no token of an earlier turn", async () => {
    await ask();
    setState({ active: "container", turn: 2 });
    expect(outcome(await ask())).toBe("not_active");
    expect(await ask(clientOf("h1"))).toMatchObject({
      grant: { accessToken: "sender-token-2", turn: 2n },
    });
  });

  it.each([
    ["another side", { active: "container", turn: 2 }],
    ["nobody", { active: "neither", turn: 2 }],
    ["nobody, without a new turn", { active: "neither" }],
    ["itself in a later turn", { turn: 2 }],
    ["one that has to wait", { earliest_activation_at: "2031-01-01T00:00:00Z" }],
  ])("may become %s while a token is made, which is thrown away", async (_, state) => {
    cloud.before = (part) => {
      if (part === "iam") setState(state);
    };
    expect(outcome(await ask())).toBe("not_active");
    expect(cloud.minted).toHaveLength(1);
  });

  it("is checked twice for a cached token too", async () => {
    await ask();
    let reads = 0;
    cloud.before = (part) => {
      if (part === "active_side" && ++reads === 2) setState({ turn: 2 });
    };
    expect(outcome(await ask())).toBe("not_active");
    expect(reads).toBe(2);
  });

  const valid = {
    active: "worker",
    turn: 1,
    earliest_activation_at: "2020-01-01T00:00:00Z",
  };
  it.each([
    ["null", null],
    ["a list", [valid]],
    ["an unknown side", { ...valid, active: "hidden" }],
    ["no side", { ...valid, active: undefined }],
    ["turn 0", { ...valid, turn: 0 }],
    ["half a turn", { ...valid, turn: 1.5 }],
    ["a turn as text", { ...valid, turn: "1" }],
    ["no time", { ...valid, earliest_activation_at: undefined }],
    ["a date only", { ...valid, earliest_activation_at: "2020-01-01" }],
    ["a time without a zone", { ...valid, earliest_activation_at: "2020-01-01T00:00:00" }],
    ["an impossible day", { ...valid, earliest_activation_at: "2020-02-30T00:00:00Z" }],
    ["an unknown field", { ...valid, paused: true }],
  ])("isn't guessed from %s", async (_, state) => {
    cloud.state = state;
    expect(outcome(await ask())).toBe("unavailable");
    expect(cloud.minted).toEqual([]);
    expect(events.at(-1)).toEqual({
      type: "token_refused",
      code: "unavailable",
      side: "worker",
      kid: "w1",
      dependency: "active_side",
      problem: "bad_answer",
    });
  });
});

describe("an outage", () => {
  const failures: [string, string, () => Response | Promise<Response>][] = [
    ["an error", "status", () => new Response("hidden", { status: 500 })],
    ["a refusal", "status", () => new Response("hidden", { status: 403 })],
    ["a missing object", "status", () => new Response("hidden", { status: 404 })],
    [
      "a redirect",
      "redirect_refused",
      () =>
        new Response(null, {
          status: 307,
          headers: { Location: "https://hidden.example.com/" },
        }),
    ],
    [
      "a network error",
      "unreachable",
      () => {
        throw new TypeError("hidden");
      },
    ],
  ];
  const parts: Part[] = ["metadata", "nonces", "active_side", "iam"];
  it.each(
    parts.flatMap((part) =>
      failures.map(([name, problem, answer]) => ({ part, name, problem, answer })),
    ),
  )("of $part with $name gives nobody a token", async ({ part, problem, answer }) => {
    cloud.instead[part] = answer;
    const response = await rawAnswer();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      code: "TOKEN_ERROR_CODE_UNAVAILABLE",
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ dependency: part, problem });
    delete cloud.instead[part];
    expect(outcome(await ask())).toMatch(/^sender-token-/);
  });

  it.each<[Part, string, unknown]>([
    ["metadata", "no header of its own", { access_token: "hidden", expires_in: 9 }],
    ["iam", "no token", { expireTime: "2030-01-01T01:00:00Z" }],
    ["iam", "no end", { accessToken: "hidden" }],
    ["iam", "a past end", { accessToken: "hidden", expireTime: "2030-01-01T00:00:00Z" }],
    ["iam", "too late an end", { accessToken: "hidden", expireTime: "2030-01-01T02:00:00Z" }],
    ["iam", "a bad token", { accessToken: "hidden\n", expireTime: "2030-01-01T01:00:00Z" }],
    ["iam", "nothing", null],
  ])("can also be an answer of %s with %s", async (part, _, answer) => {
    cloud.instead[part] = () => Response.json(answer);
    expect(outcome(await ask())).toBe("unavailable");
    expect(events[0]).toMatchObject({ dependency: part, problem: "bad_answer" });
  });

  it("of the second check withholds the token", async () => {
    cloud.before = (part) => {
      if (part === "iam") {
        cloud.instead.active_side = () => new Response("", { status: 503 });
      }
    };
    expect(outcome(await ask())).toBe("unavailable");
    expect(cloud.minted).toHaveLength(1);
  });

  it("ends in time if Google hangs", async () => {
    cloud.instead.nonces = () => new Promise(() => {});
    const { fetch } = cloud;
    // Like the real fetch, which ends with its signal.
    await server.stop();
    server = await startTokenBrokerServer(
      readBrokerConfig({ ...brokerServerSettings, HOST: "127.0.0.1", PORT: "0" }),
      {
        clock,
        report: (event) => events.push(event),
        fetch: (request) =>
          Promise.race([
            fetch(request),
            new Promise<never>((_, reject) =>
              request.signal.addEventListener("abort", () =>
                reject(request.signal.reason),
              ),
            ),
          ]),
      },
    );
    expect(outcome(await ask())).toBe("unavailable");
    expect(events[0]).toMatchObject({
      dependency: "nonces",
      problem: "unreachable",
    });
  }, 10_000);
});

describe("the broker's own token", () => {
  it("is reused until 2 minutes before its end", async () => {
    await ask();
    clock.advance(58 * minute - 1);
    await ask();
    expect(cloud.count("metadata")).toBe(1);
    clock.advance(1);
    await ask();
    expect(cloud.count("metadata")).toBe(2);
  });

  it("is replaced after Google refused it", async () => {
    await ask();
    cloud.instead.nonces = () => new Response("", { status: 401 });
    expect(outcome(await ask())).toBe("unavailable");
    delete cloud.instead.nonces;
    expect(outcome(await ask())).toBe("sender-token-1");
    expect(cloud.count("metadata")).toBe(2);
  });
});

describe("a burst", () => {
  /** Holds back what Google answers, until it is opened. */
  function hold(part: Part) {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    cloud.before = (current) => (current === part ? opened : undefined);
    return () => open();
  }
  const until = async (holds: () => boolean) => {
    for (let i = 0; i < 500 && !holds(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(holds()).toBe(true);
  };

  it("on a cold start asks Google once", async () => {
    const open = hold("iam");
    const asked = Array.from({ length: 30 }, () => ask());
    await until(() => cloud.count("active_side") === 30);
    open();
    expect(new Set((await Promise.all(asked)).map(outcome))).toEqual(
      new Set(["sender-token-1"]),
    );
    expect(cloud.count("iam")).toBe(1);
    expect(cloud.count("metadata")).toBe(1);
  });

  it("beyond the limit is slowed down, but not for those without a key", async () => {
    await start({ TOKEN_BROKER_MAX_CONCURRENT: "2" });
    const open = hold("iam");
    const asked = [ask(), ask()];
    await until(() => cloud.count("active_side") === 2);
    const third = await rawAnswer();
    expect(third.status).toBe(429);
    expect(third.headers.get("Retry-After")).toBe("1");
    expect(await third.json()).toEqual({
      code: "TOKEN_ERROR_CODE_SLOW_DOWN",
      retry_after_seconds: 1,
    });
    expect((await rawAnswer(() => ({ body: "{ }" }))).status).toBe(401);
    expect((await send(server.port, "/healthz")).status).toBe(200);
    open();
    expect((await Promise.all(asked)).map(outcome)).toEqual([
      "sender-token-1",
      "sender-token-1",
    ]);
    expect(outcome(await ask())).toBe("sender-token-1");
  });

  it("across a change of turn never shares a token", async () => {
    const open = hold("iam");
    const early = ask();
    await until(() => cloud.count("iam") === 1);
    setState({ active: "container", turn: 2 });
    const late = ask(clientOf("h1"));
    await until(() => cloud.count("iam") === 2);
    open();
    expect(outcome(await early)).toBe("not_active");
    expect(await late).toMatchObject({
      grant: { accessToken: "sender-token-2", turn: 2n },
    });
  });
});

it("says that it is healthy without asking Google", async () => {
  const answer = await send(server.port, "/healthz");
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe('{"status":"ok"}');
  expect(answer.headers.get("Cache-Control")).toBe("no-store");
  expect(answer.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(cloud.calls).toEqual([]);
});

describe("the settings", () => {
  const key = "AQEB".repeat(16);

  it("have defaults", () => {
    expect(readBrokerConfig(brokerServerSettings)).toMatchObject({
      stateObject: "active-side.json",
      host: undefined,
      port: 8080,
      shutdownGraceMillis: 15_000,
      maxConcurrent: 32,
    });
  });

  it.each<Record<string, string | undefined>>([
    ...Object.keys(brokerServerSettings).map((name) => ({ [name]: undefined })),
    { TOKEN_BROKER_ENVIRONMENT: "Hidden" },
    { TOKEN_BROKER_FCM_SENDER_SA: "hidden@example.com" },
    { TOKEN_BROKER_FCM_SENDER_SA: "hidden/../x@example-project.iam.gserviceaccount.com" },
    { TOKEN_BROKER_NONCE_BUCKET: "hidden/x" },
    { TOKEN_BROKER_STATE_BUCKET: "hidden..x" },
    { TOKEN_BROKER_STATE_OBJECT: "hidden?x" },
    { TOKEN_BROKER_MAX_CONCURRENT: "0" },
    { PORT: "hidden" },
    { SHUTDOWN_GRACE_SECONDS: "-1" },
    ...[
      "hidden",
      "[]",
      "{}",
      '{"worker":{}}',
      '{"worker":"hidden"}',
      `{"neither":{"a":"${key}"}}`,
      `{"Hidden":{"a":"${key}"}}`,
      `{"worker":{"hidden key":"${key}"}}`,
      `{"worker":{"a":"${key}="}}`,
      '{"worker":{"a":"AQEB"}}',
      callerKeysOf({ worker: { a: "AQEB", b: "AgIC", c: "AwMD" } }),
      callerKeysOf({ worker: { a: "AQEB" }, container: { a: "AgIC" } }),
      callerKeysOf({ worker: { a: "AQEB" }, container: { b: "AQEB" } }),
    ].map((value) => ({ TOKEN_BROKER_CALLER_KEYS: value })),
  ])("are refused with %j, without their values", (change) => {
    const read = () => readBrokerConfig({ ...brokerServerSettings, ...change });
    expect(read).toThrow(ConfigurationError);
    expect(read).toThrow(new RegExp(Object.keys(change)[0] as string));
    expect(read).not.toThrow(/hidden|AQEB/i);
  });
});

describe("the process", () => {
  let google: Server;
  let env: Record<string, string>;
  /** Google answers after this. */
  let gate: Promise<void>;

  beforeEach(async () => {
    // Unlike the server above, the process has the real time.
    const processCloud = new FakeGoogleCloud();
    gate = Promise.resolve();
    google = createServer(async (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const method = String(incoming.headers["x-method"]);
      const headers = new Headers();
      for (const name of [
        "authorization",
        "content-type",
        "metadata-flavor",
        "cache-control",
      ]) {
        const value = incoming.headers[name];
        if (value) headers.set(name, String(value));
      }
      const answer = await processCloud.fetch(
        new Request(String(incoming.headers["x-url"]), {
          method,
          headers,
          redirect: "manual",
          ...(method === "GET" ? {} : { body: Buffer.concat(chunks).toString() }),
        }),
      );
      await gate;
      outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
      outgoing.end(await answer.text());
    });
    google.listen(0, "127.0.0.1");
    await once(google, "listening");
    env = {
      ...brokerServerSettings,
      HOST: "127.0.0.1",
      PORT: "0",
      FAKE_GOOGLE_URL: `http://127.0.0.1:${(google.address() as AddressInfo).port}/`,
    };
  });

  afterEach(() => {
    google.closeAllConnections();
    google.close();
  });

  const run = (settings = env) =>
    runMain([], settings, "adapters/token-broker/main.js");

  it.each(["SIGTERM", "SIGINT"] as const)(
    "finishes what is in progress after %s",
    async (signal) => {
      const main = run();
      const { port } = await eventOf(main, ({ type }) => type === "listening");
      let open = () => {};
      gate = new Promise((resolve) => (open = resolve));
      const arrived = once(google, "request");
      const client = new TokenBroker(
        readFcmBrokerConfig(brokerSettings("w1")).broker,
        { now: Date.now },
        async (request) =>
          send(port, "/v1/token", {
            method: "POST",
            headers: {
              Host: "a",
              Authorization: request.headers.get("Authorization") ?? "",
            },
            body: await request.text(),
          }),
      );
      const asked = ask(client);
      await arrived;
      main.child.kill(signal);
      await eventOf(main, ({ type }) => type === "stopping");
      await expect(send(port, "/healthz")).rejects.toThrow();
      open();
      expect(outcome(await asked)).toBe("sender-token-1");
      expect(await main.exited).toBe(0);
      expect(main.events().at(-1)).toEqual({ type: "stopped", drained: true });
      expect(main.stdout() + main.stderr()).not.toMatch(/-token-\d|AQEB|sig=/);
    },
    30_000,
  );

  it("doesn't start with a bad setting, and doesn't show it", async () => {
    const main = run({ ...env, TOKEN_BROKER_CALLER_KEYS: "hidden" });
    expect(await main.exited).toBe(1);
    expect(main.stderr()).toBe(
      "token-broker: TOKEN_BROKER_CALLER_KEYS is not JSON\n",
    );
  }, 30_000);
});

/** Sends exactly this text, and returns all that comes until the end. */
async function exchange(text: string): Promise<string> {
  const socket = connect(server.port, "127.0.0.1");
  socket.write(text);
  let answer = "";
  for await (const chunk of socket.setEncoding("utf8")) answer += chunk;
  return answer;
}
