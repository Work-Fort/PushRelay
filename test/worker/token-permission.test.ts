import { describe, expect, it } from "vitest";
import { setUpBrokerWorker } from "./open-broker-relay.js";

const sleep = (millis: number) =>
  new Promise((resolve) => setTimeout(resolve, millis));

describe("the Worker with a short permission", () => {
  const { broker, google, createClient } = setUpBrokerWorker();

  it("stops at its end, and goes on with the next one", async () => {
    broker.permissionSeconds = 6;
    const client = await createClient();
    const { credential } = await client.enroll();
    const { wakeToken, registrationId } = await client.register(credential);
    expect((await client.wake(wakeToken)).status).toBe(202);
    broker.active = "neither";
    await sleep(6_500);
    const sent = google().sent.length;
    for (const path of ["/v1/registrations/revoke", "/v1/device/revoke"]) {
      const answer = await client.manage(credential, path);
      expect([path, answer.status]).toEqual([path, 503]);
      expect(answer.body.code).toBe("provider_unavailable");
    }
    expect((await client.call("/v1/enrollments")).status).toBe(503);
    expect((await client.wake(wakeToken)).status).toBe(503);
    expect(google().sent).toHaveLength(sent);

    broker.active = "worker";
    await sleep(1_100);
    expect((await client.wake(wakeToken)).status).toBe(202);
    for (const path of ["/v1/registrations/revoke", "/v1/device/revoke"]) {
      const answer = await client.manage(credential, path, {
        registration_id: registrationId,
      });
      expect([path, answer.status]).toEqual([path, 204]);
    }
  });
});

describe("the Worker with a token broker and a service account", () => {
  const { broker, createClient } = setUpBrokerWorker({
    FCM_SERVICE_ACCOUNT: "hidden",
  });

  it("does nothing at all", async () => {
    const client = await createClient();
    for (const path of ["/v1/enrollments", "/v1/device/revoke", "/v1/wake"]) {
      const { status, body } = await client.call(path);
      expect(status).toBe(500);
      expect(JSON.stringify(body)).not.toContain("hidden");
    }
    expect(broker.requests).toEqual([]);
  });
});
