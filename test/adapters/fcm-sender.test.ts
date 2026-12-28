import { beforeEach, describe, expect, it } from "vitest";
import { FcmSender } from "../../src/adapters/fcm/fcm-sender.js";
import {
  createServiceAccountSigner,
  type FcmSigner,
} from "../../src/adapters/fcm/signer.js";
import { ManualClock } from "../../src/adapters/memory/index.js";
import {
  ConfigurationError,
  RedirectRefusedError,
  type PushMessage,
} from "../../src/core/index.js";
import {
  androidPackage,
  createServiceAccount,
  FakeGoogle,
  fcmAnswer,
  fcmError,
} from "../support/fake-google.js";

const wake: PushMessage = {
  providerToken: "test-token",
  payload: { v: 1, route: "reg_1" },
  urgency: "high",
};

let google: FakeGoogle;
let sender: FcmSender;
let now: number;
const start = Date.parse("2026-12-28T09:00:00Z");

const createSender = async (fetch: (request: Request) => Promise<Response>) =>
  new FcmSender({
    signer: createServiceAccountSigner(
      (await createServiceAccount()).serviceAccount,
    ),
    androidPackage,
    clock: { now: () => now },
    fetch,
  });

beforeEach(async () => {
  now = start;
  google = new FakeGoogle((await createServiceAccount()).publicKey);
  sender = await createSender(google.fetch);
});

describe("what FCM gets", () => {
  it("is a wake with only its version and route", async () => {
    expect(await sender.send(wake)).toEqual({ kind: "accepted" });
    expect(google.raw).toEqual([
      {
        message: {
          token: "test-token",
          data: { v: "1", route: "reg_1" },
          android: {
            priority: "HIGH",
            ttl: "86400s",
            restricted_package_name: androidPackage,
          },
        },
      },
    ]);
  });

  it("is a challenge that ends with its handle", async () => {
    const payload = { v: 1, challenge: "test-challenge" } as const;
    await sender.send({ ...wake, payload, urgency: "normal" });
    expect(google.raw[0].message).toMatchObject({
      data: { v: "1", challenge: "test-challenge" },
      android: { priority: "NORMAL", ttl: "300s" },
    });
  });
});

describe("the access token", () => {
  it("is asked for with a signed assertion", async () => {
    await sender.send(wake);
    const iat = start / 1000;
    expect(google.assertions).toEqual([
      {
        header: { alg: "RS256", typ: "JWT", kid: "test-key" },
        claims: {
          iss: "relay@example-project.iam.gserviceaccount.com",
          scope: "https://www.googleapis.com/auth/firebase.messaging",
          aud: "https://oauth2.googleapis.com/token",
          iat,
          exp: iat + 3600,
        },
      },
    ]);
  });

  it("is used again until shortly before its end", async () => {
    await sender.send(wake);
    now = start + 55 * 60_000 - 1;
    await sender.send(wake);
    expect(google.assertions).toHaveLength(1);
    now += 1;
    expect(await sender.send(wake)).toEqual({ kind: "accepted" });
    expect(google.assertions).toHaveLength(2);
  });

  it("is replaced once if FCM refuses it", async () => {
    const refuse = () => Response.json({}, { status: 401 });
    google.sendAnswers.push(refuse);
    expect(await sender.send(wake)).toEqual({ kind: "accepted" });
    expect(google.assertions).toHaveLength(2);
    google.sendAnswers.push(refuse, refuse);
    expect(await sender.send(wake)).toEqual({ kind: "misconfigured" });
    expect(google.raw).toHaveLength(4);
  });

  it.each([
    [400, { kind: "misconfigured" }],
    [401, { kind: "misconfigured" }],
    [429, { kind: "unavailable", retryAfterSeconds: 60 }],
    [503, { kind: "unavailable" }],
    // Without a token in it.
    [200, { kind: "unavailable" }],
  ])("can be refused with a %i", async (status, result) => {
    google.tokenAnswers.push(() => Response.json({}, { status }));
    expect(await sender.send(wake)).toEqual(result);
    expect(google.raw).toEqual([]);
    expect(await sender.send(wake)).toEqual({ kind: "accepted" });
  });
});

describe("FCM's answer", () => {
  it.each([
    ["UNREGISTERED", () => fcmError(404, "UNREGISTERED"), "unregistered"],
    // For example a project that doesn't exist.
    [
      "a plain 404",
      () =>
        Response.json(
          { error: { code: 404, status: "NOT_FOUND" } },
          { status: 404 },
        ),
      "misconfigured",
    ],
    [
      "a 404 that isn't JSON",
      () => new Response("UNREGISTERED", { status: 404 }),
      "misconfigured",
    ],
    [
      "UNREGISTERED with another status",
      () => fcmError(503, "UNREGISTERED"),
      "unavailable",
    ],
    ["INVALID_ARGUMENT", () => fcmError(400, "INVALID_ARGUMENT"), "rejected"],
    ["SENDER_ID_MISMATCH", () => fcmError(403, "SENDER_ID_MISMATCH"), "rejected"],
    ["a plain 403", () => Response.json({}, { status: 403 }), "misconfigured"],
    ["INTERNAL", () => fcmError(500, "INTERNAL"), "unavailable"],
    ["UNAVAILABLE", () => fcmError(503, "UNAVAILABLE"), "unavailable"],
  ])("%s", async (_, answer, kind) => {
    google.sendAnswers.push(answer);
    expect(await sender.send(wake)).toEqual({ kind });
  });

  it.each([
    [429, undefined, 60],
    [429, "120", 120],
    [503, "7", 7],
    [503, "Mon, 28 Dec 2026 09:00:30 GMT", 30],
    [503, "Mon, 28 Dec 2026 08:00:00 GMT", 0],
    [503, "soon", undefined],
  ])("%i with Retry-After %s", async (status, header, retryAfterSeconds) => {
    google.sendAnswers.push(() =>
      fcmError(status, "ANY", header ? { "Retry-After": header } : {}),
    );
    expect(await sender.send(wake)).toEqual(
      retryAfterSeconds === undefined
        ? { kind: "unavailable" }
        : { kind: "unavailable", retryAfterSeconds },
    );
  });

  it("can be missing", async () => {
    const offline = await createSender(() =>
      Promise.reject(new TypeError("network")),
    );
    expect(await offline.send(wake)).toEqual({ kind: "unavailable" });
  });

  it("can't be a redirect", async () => {
    google.sendAnswers.push(
      () =>
        new Response(null, {
          status: 307,
          headers: { Location: "https://other.example.com/" },
        }),
    );
    await expect(sender.send(wake)).rejects.toThrow(RedirectRefusedError);
  });
});

describe("the service account", () => {
  const change = async (more: object) =>
    JSON.stringify({
      ...JSON.parse((await createServiceAccount()).serviceAccount),
      ...more,
    });
  const open = (serviceAccount: string) =>
    new FcmSender({
      signer: createServiceAccountSigner(serviceAccount),
      androidPackage,
      clock: new ManualClock(),
      fetch: google.fetch,
    });

  it("must be complete", async () => {
    for (const bad of [
      "secret",
      "null",
      "{}",
      await change({ project_id: "../other" }),
      await change({ private_key: "" }),
    ]) {
      expect(() => open(bad)).toThrow(ConfigurationError);
      expect(() => open(bad)).not.toThrow(/secret|other/);
    }
  });

  it("must have a usable key", async () => {
    const bad = open(await change({ private_key: "secret" }));
    const error = await bad.send(wake).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ConfigurationError);
    expect(String(error)).not.toContain("secret");
  });
});

describe("a signer outside of this process", () => {
  const open = async (sign: FcmSigner["sign"]) => {
    const { serviceAccount } = await createServiceAccount();
    return new FcmSender({
      signer: { ...createServiceAccountSigner(serviceAccount), sign },
      androidPackage,
      clock: { now: () => now },
      fetch: google.fetch,
    });
  };

  it("gets the claims and a signal to give up, and is all that FCM needs", async () => {
    const { serviceAccount } = await createServiceAccount();
    const inner = createServiceAccountSigner(serviceAccount);
    const signals: AbortSignal[] = [];
    const remote = await open((claims, signal) => {
      signals.push(signal);
      return inner.sign(claims, signal);
    });
    expect(await remote.send(wake)).toEqual({ kind: "accepted" });
    expect(signals).toEqual([expect.any(AbortSignal)]);
  });

  it("makes sends fail for now while it is unreachable", async () => {
    const remote = await open(() => Promise.reject(new TypeError("network")));
    expect(await remote.send(wake)).toEqual({ kind: "unavailable" });
    expect(google.raw).toEqual([]);
  });
});

it("fakes each result as FCM would say it", async () => {
  for (const kind of ["unregistered", "rejected", "misconfigured"] as const) {
    google.sendAnswers.push(() => fcmAnswer({ kind }));
    expect(await sender.send(wake)).toEqual({ kind });
  }
});
