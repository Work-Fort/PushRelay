import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { relayPaths } from "../../src/core/index.js";
import { TokenErrorCode } from "../../src/gen/workfort/pushrelay/token/v1/token_pb.js";
import { brokerError } from "../support/fake-token-broker.js";
import type { Answer, Client } from "../support/test-relay.js";
import { setUpBrokerWorker } from "./open-broker-relay.js";

const sleep = (millis: number) =>
  new Promise((resolve) => setTimeout(resolve, millis));

const expectRetry = (answer: Answer) => {
  expect(answer.status).toBe(503);
  expect(answer.body.code).toBe("provider_unavailable");
};

const beginEnrollment = (client: Client) =>
  client.call("/v1/enrollments", {
    provider: "PUSH_PROVIDER_FCM",
    provider_token: `token-${randomUUID()}`,
  });

async function revokeAll(
  client: Client,
  { credential, registrationId }: { credential: string; registrationId: string },
) {
  const registration = await client.manage(
    credential,
    "/v1/registrations/revoke",
    { registration_id: registrationId },
  );
  expect(registration.status).toBe(204);
  const device = await client.manage(credential, "/v1/device/revoke");
  expect(device.status).toBe(204);
}

describe("the Worker with a token broker", () => {
  const { broker, google, createClient } = setUpBrokerWorker();

  /** A device with a registration, and a broker that gives nothing any more. */
  async function enrollBeforeOutage() {
    broker.answers.length = 0;
    broker.active = "worker";
    broker.permissionSeconds = 6;
    const client = await createClient();
    // The Worker may still wait after the outage of another test.
    await expect
      .poll(async () => (await beginEnrollment(client)).status, {
        timeout: 5_000,
        interval: 500,
      })
      .toBe(200);
    const { credential } = await client.enroll();
    const enrollment = await client.beginEnrollment();
    const rotation = await client.beginRotation(credential);
    const registration = await client.register(credential);
    expect((await client.wake(registration.wakeToken)).status).toBe(202);
    broker.active = "neither";
    await sleep(6_500);
    return { client, credential, enrollment, rotation, ...registration };
  }

  it("RevokeDeviceAndRegistrationSucceedWhenTokenBrokerDown", async () => {
    const { client, wakeToken, ...enrolled } = await enrollBeforeOutage();
    const other = await client.register(enrolled.credential);
    const asked = broker.requests.length;
    await revokeAll(client, enrolled);
    expect(broker.requests).toHaveLength(asked);

    broker.active = "worker";
    for (const token of [wakeToken, other.wakeToken]) {
      await expect
        .poll(async () => (await client.wake(token)).status, {
          timeout: 5_000,
          interval: 500,
        })
        .toBe(401);
    }
  });

  it("WakeFailsClosed503WhenTokenBrokerUnavailable", async () => {
    const { client, wakeToken } = await enrollBeforeOutage();
    const sent = google().sent.length;
    broker.answers.push(() => brokerError(TokenErrorCode.SLOW_DOWN, 2));
    const limited = await client.wake(wakeToken);
    expectRetry(limited);
    expect(limited.headers.get("Retry-After")).toBe("2");
    expectRetry(await client.wake(wakeToken));
    expectRetry(await beginEnrollment(client));
    expect(google().sent).toHaveLength(sent);

    // The device is still valid.
    broker.active = "worker";
    await expect
      .poll(async () => (await client.wake(wakeToken)).status, {
        timeout: 5_000,
        interval: 500,
      })
      .toBe(202);
    expect(google().sent).toHaveLength(sent + 1);
  });

  it("CreateRegistrationAndCompletionsSucceedWhenTokenBrokerDown", async () => {
    const { client, credential, enrollment, rotation } =
      await enrollBeforeOutage();
    const asked = broker.requests.length;
    const enrolled = await client.call("/v1/enrollments/complete", enrollment);
    expect(enrolled.status).toBe(200);
    for (const owner of [credential, enrolled.body.device_credential]) {
      expect((await client.register(owner)).wakeToken).toBeTruthy();
    }
    const rotated = await client.manage(
      credential,
      "/v1/token-rotations/complete",
      rotation,
    );
    expect(rotated.status).toBe(200);
    expect(broker.requests).toHaveLength(asked);
  });
});

describe("the Worker with RELAY_STANDBY", () => {
  const { broker, google, createClient, createSeedingClient } =
    setUpBrokerWorker({ RELAY_STANDBY: "true" });

  it("StandbyModeFencesEnrollmentsAndRegistrationsWhileAllowingRevokes", async () => {
    const seeding = await createSeedingClient();
    seeding.now = Date.now();
    const { credential } = await seeding.enroll();
    const registration = await seeding.register(credential);

    const client = await createClient();
    const revocations = ["/v1/registrations/revoke", "/v1/device/revoke"];
    for (const path of relayPaths.filter((path) => !revocations.includes(path))) {
      expectRetry(await client.manage(credential, path));
    }
    expectRetry(await client.wake(registration.wakeToken));
    expect((await seeding.wake(registration.wakeToken)).status).toBe(202);

    await revokeAll(client, { credential, ...registration });
    expect((await seeding.wake(registration.wakeToken)).status).toBe(401);
    expect(broker.requests).toEqual([]);
    expect(google().sent).toEqual([]);
  });
});

describe.each([
  ["a token broker and a service account", { FCM_SERVICE_ACCOUNT: "hidden" }],
  ["an unclear RELAY_STANDBY", { RELAY_STANDBY: "hidden" }],
])("the Worker with %s", (_name, change) => {
  const { broker, createClient } = setUpBrokerWorker(change);

  it("does nothing at all", async () => {
    const client = await createClient();
    for (const path of relayPaths) {
      const { status, body } = await client.call(path);
      expect([path, status]).toEqual([path, 500]);
      expect(JSON.stringify(body)).not.toContain("hidden");
    }
    expect(broker.requests).toEqual([]);
  });
});
