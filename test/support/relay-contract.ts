import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  hashSecret,
  maxGrantTtlSeconds,
  pendingTtlMillis,
  shardOfToken,
  type SealedToken,
  type Shard,
} from "../../src/core/index.js";
import {
  Client,
  createProof,
  dpopFixture,
  fixtureKey,
  fort,
  lifecycleFixture,
  otherFort,
  sha256,
  signJws,
  type Answer,
  type Call,
  type TestRelay,
} from "./test-relay.js";

function expectError(answer: Answer, status: number, code: string) {
  expect([answer.status, answer.body?.code]).toEqual([status, code]);
  expect(answer.sent).toEqual([]);
}

function expectDpopError(answer: Answer, error: string) {
  expectError(answer, 401, error);
  expect(answer.headers.get("WWW-Authenticate")).toContain(
    `DPoP error="${error}"`,
  );
}

const lastPart = (text: string, change: (text: string) => string) => {
  const cut = text.lastIndexOf("_") + 1;
  return text.slice(0, cut) + change(text.slice(cut));
};

/** The relay may be shared by all tests. */
export type OpenRelay = () => Promise<TestRelay>;

/** Every case of dpop_ed25519.json of Work-Fort/Proto. */
export function describeDpopContract(name: string, open: OpenRelay): void {
  describe(`${name}: DPoP`, () => {
    let relay: TestRelay;
    let client: Client;
    beforeAll(async () => {
      relay = await open();
    });
    // Each has its own address, and so its own quotas.
    beforeEach(() => {
      client = new Client(relay);
    });

    describe("dpop_ed25519.json, byte for byte", () => {
      const { registration, relay: fixtureRelay, cases } = dpopFixture;

      const seedGrant = async (shard: Shard) => {
        const store = relay.store.forShard(shard);
        const expiresAt = Date.parse("2100-01-01T00:00:00Z");
        const deviceId = randomUUID();
        const pending = {
          handleHash: await hashSecret(randomUUID()),
          challengeHash: await hashSecret(randomUUID()),
        };
        await store.createPending({
          ...pending,
          purpose: "enrollment",
          provider: "fcm",
          sealedToken: "sealed" as SealedToken,
          expiresAt,
        });
        await store.completeEnrollment({
          ...pending,
          deviceId,
          credentialHash: await hashSecret(randomUUID()),
          now: 0,
        });
        await store.createRegistration({
          registrationId: randomUUID(),
          generation: 1,
          deviceId,
          wakeTokenHash: await hashSecret(registration.wake_token),
          senderKeyThumbprint: fixtureKey(registration.bound_key).jkt,
          expiresAt,
        });
      };

      // Each case has its own shard, and so no used proofs.
      it.each(cases.map((c, index) => ({ ...c, index })))(
        "$id",
        async ({ steps, index }) => {
          const shard = index.toString(16).padStart(2, "0") as Shard;
          await seedGrant(shard);
          for (const step of steps) {
            const answer = await relay.authorize({
              headers: { Authorization: step.authorization, DPoP: step.dpop },
              shard,
              url: fixtureRelay.url,
              now: step.now * 1000,
            });
            expect(answer.status).toBe(step.expect.http_status);
            if (step.expect.error) expectDpopError(answer, step.expect.error);
          }
        },
      );
    });

    describe("dpop_ed25519.json, against POST /v1/wake", () => {
      // Signed again, for a wake token and an origin of this relay. The jti is
      // new too: the random shard can be one where a case above has used it.
      it.each(dpopFixture.cases)("$id", async ({ steps }) => {
        const { credential } = await client.enroll();
        const { wakeToken } = await client.register(credential);
        const jtiPrefix = randomUUID();
        const adapt = (text: string) =>
          text
            .replace('"jti":"', `$&${jtiPrefix}-`)
            .replace(dpopFixture.registration.ath, sha256(wakeToken))
            .replace(new URL(dpopFixture.relay.url).origin, relay.origin);
        for (const step of steps) {
          const signed = signJws(
            step.proof_header,
            adapt(step.proof_payload),
            fixtureKey(step.signed_with).private_key_jwk,
          );
          // The payload that was sent, which differs in the case "tampered".
          const payload = Buffer.from(step.dpop.split(".")[1] ?? "", "base64url");
          const parts = signed.split(".");
          parts[1] = Buffer.from(adapt(payload.toString())).toString("base64url");
          const answer = await client.wake(wakeToken, {
            now: step.now * 1000,
            headers: {
              Authorization: step.authorization.replace(
                dpopFixture.registration.wake_token,
                wakeToken,
              ),
              DPoP: parts.join("."),
            },
          });
          expect(answer.status).toBe(step.expect.http_status);
          if (step.expect.error) expectDpopError(answer, step.expect.error);
          else expect(answer.sent).toHaveLength(1);
        }
      });
    });
  });
}

/** Every vector of push_relay.json of Work-Fort/Proto that has a call to the relay. */
export function describeLifecycleContract(name: string, open: OpenRelay): void {
  describe(`${name}: lifecycle`, () => {
    let relay: TestRelay;
    let client: Client;
    beforeAll(async () => {
      relay = await open();
    });
    // Each has its own address, and so its own quotas.
    beforeEach(() => {
      client = new Client(relay);
    });

    describe("push_relay.json", () => {
      const vectors = lifecycleFixture.vectors.filter(({ services, steps }) =>
        steps.some(
          ({ route }) =>
            services.includes("push-relay") && route?.startsWith("POST /v1/"),
        ),
      );
      it("has the relay's vectors", () => expect(vectors).toHaveLength(18));

      it.each(vectors)("$id", async ({ id, steps }) => {
        // The fixture's names for secrets and IDs, and what they are here.
        const actual = new Map<string, string>();
        const named = (name: unknown) => actual.get(name as string) ?? name;
        const suffix = randomUUID();
        const translate = (request: Record<string, unknown> = {}) =>
          Object.fromEntries(
            Object.entries(request).map(([field, value]) => [
              field,
              field === "provider_token" ? `${value}-${suffix}` : named(value),
            ]),
          );

        if (!id.startsWith("enrollment")) {
          const device = await client.enroll();
          actual.set("credential", device.credential);
          for (const n of [1, 2]) {
            const grant = await client.register(device.credential);
            actual.set(`reg_${n}`, grant.registrationId);
            actual.set(`test-wake-token-${n}`, grant.wakeToken);
          }
        }
        if (id === "revoke-registration-fort-offline") {
          await client.manage(
            actual.get("credential") ?? "",
            "/v1/registrations/revoke",
            { registration_id: actual.get("reg_1") },
          );
        }
        let usedProof = "";
        if (id === "wake-refused") {
          const token = actual.get("test-wake-token-1") ?? "";
          usedProof = createProof(token, client.wakeUrl, client.now);
          const first = await client.wake(token, { headers: { DPoP: usedProof } });
          expect(first.status).toBe(202);
        }

        let sent: Answer["sent"] = [];
        const allSent: Answer["sent"][number][] = [];
        for (const step of steps) {
          if (step.kind === "message") {
            const { challenge, ...rest } = step.message ?? {};
            // Challenges can arrive in another order than they are named in.
            const push = challenge
              ? allSent.find(({ payload }) => "challenge" in payload)
              : sent[0];
            expect(push).toBeDefined();
            if (!push) continue;
            if (challenge && "challenge" in push.payload) {
              allSent.splice(allSent.indexOf(push), 1);
              actual.set(String(challenge), push.payload.challenge);
              expect(push.payload).toEqual({
                ...rest,
                challenge: push.payload.challenge,
              });
            } else {
              expect(push.payload).toEqual(translate(rest));
            }
            continue;
          }
          const path = step.route?.replace("POST ", "") ?? "";
          if (step.kind !== "call" || !path.startsWith("/v1/")) continue;

          const { http_status: status, response, effects = [] } = step.expect!;
          const expiresAt = response?.expires_at;
          if (typeof expiresAt === "string") {
            client.now =
              Date.parse(expiresAt) -
              ("wake_token" in response!
                ? maxGrantTtlSeconds * 1000
                : pendingTtlMillis);
          }

          const more: { -readonly [K in keyof Call]?: Call[K] } = {};
          if (status === 503) more.push = { kind: "unavailable" };
          if (status === 410) more.push = { kind: "unregistered" };
          if (status === 429) {
            more.quotas = { "wake-registration": { limit: 0, windowSeconds: 30 } };
          }

          let answer: Answer;
          const caller = step.caller ?? "";
          if (path === "/v1/wake") {
            const [, scheme, token] = /Authorization: (\w+) ([\w-]+)/.exec(caller)!;
            const wakeToken = String(named(token));
            const key = /Idempotency-Key: ([\w-]+)/.exec(caller)?.[1];
            answer = await client.wake(wakeToken, {
              ...more,
              body: step.request,
              headers: {
                Authorization: `${scheme} ${wakeToken}`,
                ...(key ? { "Idempotency-Key": key } : {}),
                ...(caller.includes("used before") ? { DPoP: usedProof } : {}),
              },
            });
          } else {
            const body = translate(step.request);
            answer = caller.includes("device credential")
              ? await client.manage(actual.get("credential") ?? "", path, body)
              : await client.call(path, body);
          }

          expect(answer.status).toBe(status);
          sent = answer.sent;
          allSent.push(...sent);
          for (const [field, value] of Object.entries(response ?? {})) {
            const got = answer.body[field];
            if (
              ["pending_handle", "device_credential", "device_id"].includes(field) ||
              ["registration_id", "wake_token"].includes(field)
            ) {
              expect(got).toMatch(/^(pr1|dev|reg)_/);
              expect([...actual.values()]).not.toContain(got);
              actual.set(String(value), got);
            } else {
              expect(got).toEqual(value);
            }
          }
          for (const effect of effects) {
            const header = /^(WWW-Authenticate|Retry-After): (.+)$/.exec(effect);
            if (header) {
              expect(answer.headers.get(header[1]!)).toContain(header[2]);
            }
          }
          if (path === "/v1/wake") {
            expect(sent).toHaveLength(
              status === 202 || status === 503 || status === 410 ? 1 : 0,
            );
          }
        }

        const works = async (n: number) =>
          (await client.wake(actual.get(`test-wake-token-${n}`) ?? "")).status;
        if (id === "token-rotation") expect(await works(1)).toBe(202);
        if (id === "revoke-registration" || id === "registration-replace") {
          expect(await works(1)).toBe(401);
          expect(await works(id === "revoke-registration" ? 2 : 3)).toBe(202);
        }
        if (id === "revoke-device" || id === "token-rotation-revoked") {
          expect(await works(1)).toBe(401);
          expect(await works(2)).toBe(401);
        }
        if (id === "token-rotation-concurrent") {
          const { sent } = await client.wake(actual.get("test-wake-token-1") ?? "");
          expect(sent[0]?.providerToken).toBe(`test-provider-token-3-${suffix}`);
        }
      });
    });
  });
}

/** What else the whole relay has to do. */
export function describeRelayContract(name: string, open: OpenRelay): void {
  describe(`${name}: rules`, () => {
    let relay: TestRelay;
    let client: Client;
    beforeAll(async () => {
      relay = await open();
    });
    // Each has its own address, and so its own quotas.
    beforeEach(() => {
      client = new Client(relay);
    });

    describe("completing", () => {
      it("refuses every wrong handle or challenge in the same way", async () => {
        const answer = await client.beginEnrollment();
        const { pending_handle: handle, challenge } = answer;
        const device = await client.enroll();
        const rotation = await client.beginRotation(device.credential);
        const complete = (body: unknown, now = client.now) =>
          client.call("/v1/enrollments/complete", body, { now });
        const answers = [
          await complete({ ...answer, challenge: "wrong" }),
          await complete({ pending_handle: handle }),
          await complete({ challenge }),
          await complete({ ...answer, pending_handle: "nonsense" }),
          await complete({
            ...answer,
            pending_handle: handle.replace(/^pr1_../, "pr1_zz"),
          }),
          await complete({
            ...answer,
            pending_handle: lastPart(handle, () => "A".repeat(43)),
          }),
          await complete(answer, client.now + pendingTtlMillis),
          await complete(rotation),
        ];
        for (const refused of answers) {
          expectError(refused, 409, "pending_refused");
          expect(refused.body).toEqual(answers[0]?.body);
        }
        // And none of that used it up.
        expect((await complete(answer)).status).toBe(200);
      });

      it("gives one of several concurrent requests a credential", async () => {
        const answer = await client.beginEnrollment();
        const answers = await Promise.all(
          Array.from({ length: 4 }, () =>
            client.call("/v1/enrollments/complete", answer),
          ),
        );
        expect(answers.map(({ status }) => status).sort()).toEqual([
          200, 409, 409, 409,
        ]);
      });

      it("refuses a rotation with the handle of another device or shard", async () => {
        const first = await client.enroll();
        const second = await client.enroll();
        const rotation = await client.beginRotation(first.credential);
        const enrollment = await client.beginEnrollment();
        const path = "/v1/token-rotations/complete";
        for (const [credential, body] of [
          [second.credential, rotation],
          [first.credential, enrollment],
          [first.credential, { ...rotation, pending_handle: "nonsense" }],
        ] as const) {
          const refused = await client.manage(credential, path, body);
          expectError(refused, 409, "pending_refused");
        }
        const done = await client.manage(first.credential, path, rotation);
        expect([done.status, done.body]).toEqual([200, { provider_generation: 2 }]);
      });

      it("never brings back a device that is revoked at the same time", async () => {
        const { credential } = await client.enroll();
        const { wakeToken } = await client.register(credential);
        const rotation = await client.beginRotation(credential);
        const [completed, revoked] = await Promise.all([
          client.manage(credential, "/v1/token-rotations/complete", rotation),
          client.manage(credential, "/v1/device/revoke"),
        ]);
        expect([200, 401]).toContain(completed.status);
        expect(revoked.status).toBe(204);
        expectDpopError(await client.wake(wakeToken), "invalid_token");
        const again = await client.manage(credential, "/v1/registrations");
        expectError(again, 401, "invalid_device_credential");
      });
    });

    describe("credentials", () => {
      it("name one shard for everything of a device", async () => {
        const answer = await client.beginEnrollment();
        const shard = shardOfToken(answer.pending_handle);
        const { body } = await client.call("/v1/enrollments/complete", answer);
        const { wakeToken } = await client.register(body.device_credential);
        const rotation = await client.beginRotation(body.device_credential);
        expect(shard).toMatch(/^[0-9a-f]{2}$/);
        expect(shardOfToken(body.device_credential)).toBe(shard);
        expect(shardOfToken(wakeToken)).toBe(shard);
        expect(shardOfToken(rotation.pending_handle)).toBe(shard);
      });

      it("work only for their own purpose", async () => {
        const { credential } = await client.enroll();
        const { wakeToken, registrationId } = await client.register(credential);
        for (const wrong of [
          wakeToken,
          "nonsense",
          credential.replace(/^pr1_../, "pr1_zz"),
          lastPart(credential, () => "A".repeat(43)),
        ]) {
          const refused = await client.manage(
            wrong,
            "/v1/registrations/revoke",
            { registration_id: registrationId },
          );
          expectError(refused, 401, "invalid_device_credential");
        }
        const asDpop = await client.call(
          "/v1/device/revoke",
          {},
          { headers: { Authorization: `DPoP ${credential}` } },
        );
        expectError(asDpop, 401, "invalid_device_credential");
        expectDpopError(await client.wake(credential), "invalid_token");
        expectDpopError(await client.wake("nonsense"), "invalid_token");
        expect((await client.wake(wakeToken)).status).toBe(202);
      });

      it("are not read from the URL or the body of a wake", async () => {
        const { credential } = await client.enroll();
        const { wakeToken } = await client.register(credential);
        const proof = createProof(wakeToken, client.wakeUrl, client.now);
        const answer = await client.call(
          `/v1/wake?access_token=${wakeToken}`,
          { access_token: wakeToken, wake_token: wakeToken },
          { headers: { DPoP: proof, "Idempotency-Key": "a" } },
        );
        expectDpopError(answer, "invalid_token");
      });
    });

    describe("a wake", () => {
      it("can't be sent by another Fort, or with another grant's proof", async () => {
        const { credential } = await client.enroll();
        const mine = await client.register(credential, fort);
        const theirs = await client.register(credential, otherFort);
        expectDpopError(
          await client.wake(mine.wakeToken, { key: otherFort }),
          "invalid_token",
        );
        const proof = createProof(mine.wakeToken, client.wakeUrl, client.now);
        expectDpopError(
          await client.wake(theirs.wakeToken, { headers: { DPoP: proof } }),
          "invalid_dpop_proof",
        );
        const { sent } = await client.wake(theirs.wakeToken, { key: otherFort });
        expect(sent[0]?.payload).toEqual({ v: 1, route: theirs.registrationId });
      });

      it("needs a proof", async () => {
        const { wakeToken } = await client.register(
          (await client.enroll()).credential,
        );
        for (const headers of [{ DPoP: "" }, { DPoP: "a.b.c" }]) {
          expectDpopError(
            await client.wake(wakeToken, { headers }),
            "invalid_dpop_proof",
          );
        }
      });

      it("ignores what the body says about the destination", async () => {
        const { credential } = await client.enroll();
        const mine = await client.register(credential);
        const other = await client.register(credential);
        const { sent } = await client.wake(mine.wakeToken, {
          body: { registration_id: other.registrationId, text: "hello" },
        });
        expect(sent[0]?.payload).toEqual({ v: 1, route: mine.registrationId });
      });

      it("ends with the grant", async () => {
        const { credential } = await client.enroll();
        const { wakeToken } = await client.register(credential, fort, 60);
        const at = (now: number) => client.wake(wakeToken, { now });
        expect((await at(client.now + 59_999)).status).toBe(202);
        expectDpopError(await at(client.now + 60_000), "invalid_token");
      });

      it("accepts one of several concurrent uses of a proof", async () => {
        const { credential } = await client.enroll();
        const { wakeToken } = await client.register(credential);
        const DPoP = createProof(wakeToken, client.wakeUrl, client.now);
        const answers = await Promise.all(
          Array.from({ length: 4 }, () =>
            client.wake(wakeToken, { headers: { DPoP } }),
          ),
        );
        expect(answers.map(({ status }) => status).sort()).toEqual([
          202, 401, 401, 401,
        ]);
      });

      it("isn't sent again for a dead token, until that is rotated", async () => {
        const { credential } = await client.enroll();
        const { wakeToken } = await client.register(credential);
        const push = { kind: "unregistered" } as const;
        expect((await client.wake(wakeToken, { push })).status).toBe(410);
        expectError(await client.wake(wakeToken), 410, "device_gone");
        const rotation = await client.beginRotation(credential, "token-new");
        await client.manage(credential, "/v1/token-rotations/complete", rotation);
        const { status, sent } = await client.wake(wakeToken);
        expect([status, sent[0]?.providerToken]).toEqual([202, "token-new"]);
      });
    });

    describe("one phone with two Forts", () => {
      const open = async () => {
        const token = `token-${randomUUID()}`;
        const device = await client.enroll(token);
        const first = await client.register(device.credential, fort, 60);
        const second = await client.register(device.credential, otherFort);
        const revokeFirst = () =>
          client.manage(device.credential, "/v1/registrations/revoke", {
            registration_id: first.registrationId,
          });
        const wakeFirst = (more = {}) => client.wake(first.wakeToken, more);
        const wakeSecond = (more = {}) =>
          client.wake(second.wakeToken, { key: otherFort, ...more });
        const expectSecondWorks = async (providerToken = token) => {
          const { status, sent } = await wakeSecond();
          const payload = { v: 1, route: second.registrationId };
          expect(status).toBe(202);
          expect(sent).toEqual([{ providerToken, payload, urgency: "normal" }]);
        };
        return {
          ...{ token, device, first, second },
          ...{ revokeFirst, wakeFirst, wakeSecond, expectSecondWorks },
        };
      };

      it("gets no wake of the one that is revoked", async () => {
        const phone = await open();
        const { status, sent } = await phone.wakeFirst();
        expect(status).toBe(202);
        expect(sent).toEqual([
          {
            providerToken: phone.token,
            payload: { v: 1, route: phone.first.registrationId },
            urgency: "normal",
          },
        ]);
        await phone.expectSecondWorks();

        expect((await phone.revokeFirst()).status).toBe(204);
        expectDpopError(await phone.wakeFirst(), "invalid_token");
        // Nor can the revoked Fort use the other one's grant.
        const stolen = await client.wake(phone.second.wakeToken, { key: fort });
        expectDpopError(stolen, "invalid_token");
        await phone.expectSecondWorks();
      });

      it("isn't gone for a late answer about an old token", async () => {
        const phone = await open();
        const { credential, deviceId } = phone.device;
        const rotation = await client.beginRotation(credential, "token-new");
        await client.manage(credential, "/v1/token-rotations/complete", rotation);
        const store = relay.store.forShard(shardOfToken(credential)!);
        expect(await store.markProviderGone(deviceId, 1)).toBe(false);
        expect((await phone.wakeFirst()).sent[0]?.providerToken).toBe("token-new");
        await phone.expectSecondWorks("token-new");
      });

      it("is gone for the grants it has, and not for the revoked one", async () => {
        const phone = await open();
        await phone.revokeFirst();
        const push = { kind: "unregistered" } as const;
        const gone = await phone.wakeSecond({ push });
        expect([gone.status, gone.body.code]).toEqual([410, "device_gone"]);
        expectDpopError(await phone.wakeFirst(), "invalid_token");
      });

      it.each([
        [{ kind: "unavailable" }, 503],
        [{ kind: "misconfigured" }, 500],
        [{ kind: "rejected" }, 500],
      ] as const)("isn't gone when FCM's answer is %j", async (push, status) => {
        const phone = await open();
        expect((await phone.wakeSecond({ push })).status).toBe(status);
        await phone.expectSecondWorks();
      });

      it("can log out of one while offline", async () => {
        const phone = await open();
        // The phone can't say so, but the grant ends by itself.
        client.now += 60_000;
        expectDpopError(await phone.wakeFirst(), "invalid_token");
        await phone.expectSecondWorks();
        // Back online, it repeats the call until it gets an answer.
        expect((await phone.revokeFirst()).status).toBe(204);
        expect((await phone.revokeFirst()).status).toBe(204);
        await phone.expectSecondWorks();
      });
    });

    describe("quotas", () => {
      it("count the first challenge to a token too", async () => {
        const quotas = { "challenge-target": { limit: 1, windowSeconds: 60 } };
        const begin = (provider_token: string) =>
          client.call(
            "/v1/enrollments",
            { provider: "PUSH_PROVIDER_FCM", provider_token },
            { quotas },
          );
        const token = `token-${randomUUID()}`;
        expect((await begin(token)).status).toBe(200);
        const limited = await begin(token);
        expectError(limited, 429, "rate_limited");
        expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect((await begin(`token-${randomUUID()}`)).status).toBe(200);
      });
    });
  });
}
