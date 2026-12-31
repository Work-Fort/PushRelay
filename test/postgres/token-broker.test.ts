import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { FakeTokenBroker } from "../support/fake-token-broker.js";
import { keyring } from "../support/keyrings.js";
import {
  eventOf,
  runMain,
  send,
  startFakeGoogle,
  type MainProcess,
} from "../support/node-process.js";
import { Client, type TestRelay } from "../support/test-relay.js";
import { describePostgres, setUpPostgres } from "./open-postgres.js";

const origin = "https://relay.example.com";

describePostgres("the server with a token broker", () => {
  const { schema, pool } = setUpPostgres();
  const broker = new FakeTokenBroker();
  let outside: Awaited<ReturnType<typeof startFakeGoogle>>;
  let main: MainProcess;
  let port: number;
  let client: Client;

  beforeAll(async () => {
    broker.permissionSeconds = 6;
    broker.delayMillis = 100;
    outside = await startFakeGoogle(broker);
    const url = inject("postgresUrl") ?? "";
    const options = encodeURIComponent(`-c search_path=${schema}`);
    main = runMain(["serve"], {
      ...outside.env,
      RELAY_ORIGIN: origin,
      PROVIDER_TOKEN_KEYS: keyring("k1"),
      POSTGRES_URL: `${url}${url.includes("?") ? "&" : "?"}options=${options}`,
      HOST: "127.0.0.1",
      PORT: "0",
    });
    const event = await eventOf(main, ({ type }) => type === "listening");
    expect(event).toMatchObject({ fcm: "configured", fcmMode: "token_broker" });
    ({ port } = event);
    client = new Client({
      origin,
      call: async ({ path, headers = {}, body }) => {
        const before = outside.google.sent.length;
        const response = await send(port, path, {
          method: "POST",
          headers: { ...headers, Host: "relay.example.com" },
          body: JSON.stringify(body ?? {}),
        });
        const text = await response.text();
        return {
          status: response.status,
          headers: response.headers,
          body: text ? JSON.parse(text) : undefined,
          sent: outside.google.sent.slice(before),
        };
      },
    } as Partial<TestRelay> as TestRelay);
    Object.defineProperty(client, "now", { get: () => Date.now() });
  });
  afterAll(async () => {
    main?.child.kill("SIGKILL");
    await main?.exited;
    outside?.close();
  });

  it("asks it once for many, and only revokes without a permission", async () => {
    const cold = await Promise.all(
      Array.from({ length: 30 }, () => client.wake("pr1_00_unknown")),
    );
    expect(new Set(cold.map(({ status }) => status))).toEqual(new Set([401]));
    expect(broker.requests).toHaveLength(1);
    expect(broker.maxRunning).toBe(1);

    const { credential } = await client.enroll();
    const { wakeToken, registrationId } = await client.register(credential);
    broker.revoke(broker.minted[0] ?? "");
    const wakes = await Promise.all(
      Array.from({ length: 20 }, () => client.wake(wakeToken)),
    );
    expect(new Set(wakes.map(({ status }) => status))).toEqual(new Set([202]));
    expect(broker.requests.filter((r) => r.refreshRejected)).toHaveLength(1);
    expect(broker.minted).toHaveLength(2);

    broker.active = "neither";
    await expect
      .poll(async () => (await client.wake(wakeToken)).status, {
        timeout: 10_000,
        interval: 500,
      })
      .toBe(503);
    // Only wakes need it. Revocations go on, and last.
    const revoke = (path: string, body = {}) =>
      client.manage(credential, path, body);
    const { status } = await revoke("/v1/registrations/revoke", {
      registration_id: registrationId,
    });
    expect(status).toBe(204);
    expect((await revoke("/v1/device/revoke")).status).toBe(204);
    broker.active = "worker";
    await expect
      .poll(async () => (await client.wake(wakeToken)).status, {
        timeout: 5_000,
        interval: 500,
      })
      .toBe(401);

    // Neither in the database nor in the log.
    const { rows } = await pool().query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = $1",
      [schema],
    );
    expect(rows.length).toBeGreaterThan(5);
    for (const { name } of rows) {
      const content = await pool().query(`SELECT * FROM ${schema}.${name}`);
      expect(JSON.stringify(content.rows)).not.toContain("broker-token");
    }
    const log = main.stdout() + main.stderr();
    expect(log).toContain('{"type":"token_broker_failed","reason":"not_active"}');
    expect(log).not.toContain("broker-token");
  });
});
