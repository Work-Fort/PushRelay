import { afterAll, describe, expect, inject, it } from "vitest";
import { createPool, isSchemaReady } from "../../src/adapters/postgres/index.js";
import { keyring } from "../support/keyrings.js";
import {
  eventOf,
  runMain,
  send,
  type MainProcess,
} from "../support/node-process.js";
import { describePostgres, setUpPostgres } from "./open-postgres.js";

const processes: MainProcess[] = [];
const run = (args: readonly string[], env: Record<string, string>) => {
  const main = runMain(args, env);
  processes.push(main);
  return main;
};
afterAll(async () => {
  for (const { child, exited } of processes) {
    child.kill("SIGKILL");
    await exited;
  }
});

const origin = "https://relay.example.com";
const settings = {
  RELAY_ORIGIN: origin,
  PROVIDER_TOKEN_KEYS: keyring("k1"),
  HOST: "127.0.0.1",
  PORT: "0",
};

describePostgres("the server", () => {
  const { schema, pool } = setUpPostgres();
  const env = () => {
    const url = inject("postgresUrl") ?? "";
    const options = encodeURIComponent(`-c search_path=${schema}`);
    return {
      ...settings,
      POSTGRES_URL: `${url}${url.includes("?") ? "&" : "?"}options=${options}`,
    };
  };

  it("sends nothing without FCM, and takes only its own origin", async () => {
    const main = run(["serve"], env());
    const { port, fcm } = await eventOf(main, ({ type }) => type === "listening");
    expect(fcm).toBe("unconfigured");
    const enroll = (Host: string) =>
      send(port, "/v1/enrollments", {
        method: "POST",
        headers: { Host },
        body: JSON.stringify({
          provider: "PUSH_PROVIDER_FCM",
          provider_token: "hidden",
        }),
      });
    expect((await enroll("relay.example.com")).status).toBe(500);
    expect((await enroll("other.example.com")).status).toBe(421);
    // For anyone who asks, but no way to start anything.
    expect((await send(port, "/readyz", { method: "POST" })).status).toBe(421);
    main.child.kill("SIGTERM");
    expect(await main.exited).toBe(0);
    expect(main.stdout() + main.stderr()).not.toContain("hidden");
  });

  it("limits by the client that the configured proxy names", async () => {
    const main = run([], { ...env(), CLIENT_IP_HEADER: "X-Forwarded-For" });
    const { port } = await eventOf(main, ({ type }) => type === "listening");
    const statuses = async (address: (index: number) => string) => {
      const found = new Set<number>();
      for (let index = 0; index < 125; index++) {
        const { status } = await send(port, "/v1/enrollments", {
          method: "POST",
          headers: {
            Host: "relay.example.com",
            "X-Forwarded-For": address(index),
          },
        });
        found.add(status);
      }
      return found;
    };
    // What the client makes up on the left doesn't help it.
    expect(await statuses((i) => `192.0.2.${i}, 203.0.113.1`)).toEqual(
      new Set([400, 429]),
    );
    expect(await statuses((i) => `203.0.113.1, 198.51.100.${i}`)).toEqual(
      new Set([400]),
    );
  });

  it("only revokes in standby, and stays ready", async () => {
    const main = run([], { ...env(), RELAY_STANDBY: "1" });
    const event = await eventOf(main, ({ type }) => type === "listening");
    expect(event).toMatchObject({ standby: true });
    const call = async (path: string) => {
      const { status } = await send(event.port, path, {
        method: "POST",
        headers: { Host: "relay.example.com" },
      });
      return status;
    };
    expect(await call("/v1/enrollments")).toBe(503);
    expect(await call("/v1/wake")).toBe(503);
    // Looks at the credential, which is missing.
    expect(await call("/v1/device/revoke")).toBe(401);
    expect((await send(event.port, "/readyz")).status).toBe(200);
  });

  it("is ready only with a database that has its tables", async () => {
    const main = run([], env());
    const { port } = await eventOf(main, ({ type }) => type === "listening");
    const ready = async () => (await send(port, "/readyz")).status;
    expect(await ready()).toBe(200);
    await pool().query("ALTER TABLE schema_migrations RENAME TO hidden_away");
    try {
      await expect.poll(ready, { timeout: 5_000 }).toBe(503);
      expect((await send(port, "/healthz")).status).toBe(200);
    } finally {
      await pool().query("ALTER TABLE hidden_away RENAME TO schema_migrations");
    }
    await expect.poll(ready, { timeout: 5_000 }).toBe(200);

    expect(await isSchemaReady(pool())).toBe(true);
    await pool().query("BEGIN; DELETE FROM schema_migrations; COMMIT");
    expect(await isSchemaReady(pool())).toBe(false);
    await pool().query("INSERT INTO schema_migrations VALUES (1), (999)");
    // A later version of the relay has been here.
    expect(await isSchemaReady(pool())).toBe(true);
  });

  it("isn't exported before it has its tables", async () => {
    const other = createPool({ connectionString: inject("postgresUrl") ?? "" });
    await other.query(`CREATE SCHEMA ${schema}_empty`);
    try {
      const main = run(["snapshot", "export", "/nonexistent/hidden"], {
        POSTGRES_URL: env().POSTGRES_URL.replace(schema, `${schema}_empty`),
      });
      expect(await main.exited).toBe(1);
      expect(main.stdout()).toBe("");
    } finally {
      await other.query(`DROP SCHEMA ${schema}_empty CASCADE`);
      await other.end();
    }
  });
});

describe("a wrong start", () => {
  it.each([
    [["serve"], { POSTGRES_URL: "" }, 1, "POSTGRES_URL is not set"],
    [["serve"], { POSTGRES_URL: "postgres://u:hidden@[" }, 1, "TypeError"],
    [
      ["serve"],
      { POSTGRES_URL: "postgres://u:hidden@127.0.0.1:1/x" },
      1,
      "ECONNREFUSED",
    ],
    [["serve"], { PROVIDER_TOKEN_KEYS: "hidden" }, 1, "keyring is not JSON"],
    [["serve"], { RELAY_ORIGIN: "http://hidden.example.com" }, 1, "must use https"],
    [["serve"], { RELAY_STANDBY: "hidden" }, 1, "RELAY_STANDBY must be"],
    [["snapshot", "import"], {}, 2, "Usage"],
    [["hidden"], {}, 2, "Usage"],
  ])("%j with %j ends, without a secret", async (args, change, code, says) => {
    const main = run(args, {
      ...settings,
      POSTGRES_URL: "postgres://u:hidden@127.0.0.1:1/x",
      ...change,
    });
    expect(await main.exited).toBe(code);
    expect(main.stderr()).toContain(says);
    expect(main.stdout() + main.stderr()).not.toContain("hidden");
  });
});
