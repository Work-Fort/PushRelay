import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { DurableObjectStore } from "../../src/adapters/cloudflare/durable-object-store.js";
import { exportSnapshots } from "../../src/adapters/node/snapshot-files.js";
import { PostgresStore } from "../../src/adapters/postgres/index.js";
import { keyring } from "../support/keyrings.js";
import {
  eventOf,
  runMain,
  send,
  startFakeGoogle,
  type MainProcess,
} from "../support/node-process.js";
import { createTestRelay } from "../support/relay-under-test.js";
import { Client } from "../support/test-relay.js";
import { setUpTestWorker } from "../worker/open-test-relay.js";
import { describePostgres, setUpPostgres } from "./open-postgres.js";

/**
 * The planned switchover of docs/container-deployment.md, from the Worker to the
 * container's own entrypoint in processes of its own. Only Google is fake.
 */
describePostgres("a switchover to the container's server", () => {
  const { worker, openRelay } = setUpTestWorker();
  const { schema, pool } = setUpPostgres();
  const processes: MainProcess[] = [];
  let google: Awaited<ReturnType<typeof startFakeGoogle>>;
  let directory: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    google = await startFakeGoogle();
    directory = await mkdtemp(join(tmpdir(), "push-relay-rehearsal-"));
    const url = inject("postgresUrl") ?? "";
    const options = encodeURIComponent(`-c search_path=${schema}`);
    env = {
      POSTGRES_URL: `${url}${url.includes("?") ? "&" : "?"}options=${options}`,
    };
  });
  afterAll(async () => {
    for (const { child, exited } of processes) {
      child.kill("SIGKILL");
      await exited;
    }
    google.close();
    await rm(directory, { recursive: true, force: true });
  });

  const run = (args: readonly string[], more = {}) => {
    const main = runMain(args, { ...env, ...more });
    processes.push(main);
    return main;
  };
  const runToEnd = async (...args: string[]) => {
    const main = run(args);
    return { code: await main.exited, main };
  };

  /** A cold start, as a relay for the clients of the Worker. */
  const serve = async (origin: string, keys: string) => {
    const main = run([], {
      ...google.env,
      RELAY_ORIGIN: origin,
      PROVIDER_TOKEN_KEYS: keys,
      HOST: "127.0.0.1",
      PORT: "0",
      KEY_ROTATION_INTERVAL_SECONDS: "1",
    });
    const { port } = await eventOf(main, ({ type }) => type === "listening");
    const relay = createTestRelay(
      origin,
      new PostgresStore(pool()),
      async ({ url, init }) => {
        const before = google.google.sent.length;
        const response = await send(port, new URL(url).pathname, {
          method: "POST",
          headers: {
            ...(init.headers as Record<string, string>),
            Host: new URL(origin).host,
          },
          body: init.body as string,
        });
        return { response, sent: google.google.sent.slice(before) };
      },
    );
    const client = new Client(relay);
    client.now = Date.now();
    return { main, port, client };
  };

  const statusOf = async (port: number, path: string) =>
    (await send(port, path)).status;

  it("keeps clients working, and revoked ones out", { timeout: 180_000 }, async () => {
    const before = await openRelay();
    const old = new Client(before);
    old.now = Date.now();
    const active = await old.enroll("active-token");
    const activeGrant = await old.register(active.credential);
    const rotated = await old.enroll("old-token");
    const rotatedGrant = await old.register(rotated.credential);
    const answer = await old.beginRotation(rotated.credential, "new-token");
    const completed = await old.manage(
      rotated.credential,
      "/v1/token-rotations/complete",
      answer,
    );
    expect(completed.status).toBe(200);
    const revoked = await old.enroll("revoked-token");
    const revokedGrant = await old.register(revoked.credential);
    const revocation = await old.manage(revoked.credential, "/v1/device/revoke");
    expect(revocation.status).toBe(204);

    // Export: all shards, for the owner only, without a secret.
    const files = join(directory, "source");
    const source = new DurableObjectStore((await worker.getEnv()).RELAY_STORE);
    expect(await exportSnapshots(source, files)).toEqual({
      shards: 256,
      devices: 2,
    });
    const names = await readdir(files);
    expect(names).toHaveLength(256);
    expect((await stat(join(files, "00.json"))).mode & 0o777).toBe(0o600);
    const text = (
      await Promise.all(names.map((name) => readFile(join(files, name), "utf8")))
    ).join();
    for (const secret of [
      ...[active, rotated, revoked].map(({ credential }) => credential),
      ...[activeGrant, rotatedGrant, revokedGrant].map((g) => g.wakeToken),
      ...["active", "old", "new", "revoked"].map((name) => `${name}-token`),
    ]) {
      expect(text).not.toContain(secret);
    }

    // Import, and once more as after an interruption.
    const first = await runToEnd("snapshot", "import", files);
    expect(first.main.stderr()).toBe("");
    expect(first.code).toBe(0);
    expect(first.main.events()).toEqual([
      {
        type: "imported",
        imported: 256,
        unchanged: 0,
        conflicts: [],
        devices: 2,
        revokedDevices: 0,
      },
    ]);
    const second = await runToEnd("snapshot", "import", files);
    expect(second.code).toBe(0);
    const { unchanged, conflicts, devices } = second.main.events()[0];
    expect(unchanged).toBeGreaterThan(0);
    expect({ conflicts, devices }).toEqual({ conflicts: [], devices: 0 });

    const started = await serve(before.origin, keyring("k1"));
    const { main, port, client } = started;
    expect(await statusOf(port, "/healthz")).toBe(200);
    expect(await statusOf(port, "/readyz")).toBe(200);
    const wakeWith = async (from: Client, token: string) => {
      const { status, sent } = await from.wake(token);
      return [status, sent[0]?.providerToken];
    };
    const expectRevoked = async (from: Client) => {
      expect(await wakeWith(from, revokedGrant.wakeToken)).toEqual([401, undefined]);
      const { status } = await from.manage(
        revoked.credential,
        "/v1/registrations",
      );
      expect(status).toBe(401);
    };
    expect(await wakeWith(client, activeGrant.wakeToken)).toEqual([
      202,
      "active-token",
    ]);
    expect(await wakeWith(client, rotatedGrant.wakeToken)).toEqual([
      202,
      "new-token",
    ]);
    await expectRevoked(client);

    // The old snapshots can't undo what happened since.
    const again = await runToEnd("snapshot", "import", files);
    expect(again.code).toBe(1);
    expect(again.main.events()[0].conflicts.length).toBeGreaterThan(0);
    await expectRevoked(client);

    // A token rotation on the new relay.
    const next = await client.beginRotation(active.credential, "newer-token");
    const { status: rotation } = await client.manage(
      active.credential,
      "/v1/token-rotations/complete",
      next,
    );
    expect(rotation).toBe(200);
    expect(await wakeWith(client, activeGrant.wakeToken)).toEqual([
      202,
      "newer-token",
    ]);

    // A shutdown lets a wake in progress finish.
    let release = () => {};
    google.gate.open = new Promise((resolve) => (release = resolve));
    const sentBefore = google.google.sent.length;
    const inFlight = client.wake(activeGrant.wakeToken);
    await expect.poll(() => google.google.sent.length).toBe(sentBefore + 1);
    main.child.kill("SIGTERM");
    await eventOf(main, ({ type }) => type === "stopping");
    await expect
      .poll(() => statusOf(port, "/healthz").catch(() => "refused"))
      .toBe("refused");
    expect(main.child.exitCode).toBeNull();
    release();
    expect((await inFlight).status).toBe(202);
    expect(await main.exited).toBe(0);
    expect(main.events().at(-1)).toEqual({ type: "stopped", drained: true });

    // A new key, which seals everything again until the old one can go.
    const rewrapping = await serve(before.origin, keyring("k2", "k1"));
    const done = await eventOf(
      rewrapping.main,
      ({ type, retirementSafe }) => type === "key_rotation" && retirementSafe,
    );
    expect(done).toMatchObject({ targetKeyId: "k2", shardsComplete: 256 });
    rewrapping.main.child.kill("SIGTERM");
    expect(await rewrapping.main.exited).toBe(0);

    const last = await serve(before.origin, keyring("k2"));
    expect(await wakeWith(last.client, activeGrant.wakeToken)).toEqual([
      202,
      "newer-token",
    ]);
    expect(await wakeWith(last.client, rotatedGrant.wakeToken)).toEqual([
      202,
      "new-token",
    ]);
    await expectRevoked(last.client);
    last.main.child.kill("SIGINT");
    expect(await last.main.exited).toBe(0);

    // The way back begins with an export by the command.
    const back = join(directory, "back");
    const exported = await runToEnd("snapshot", "export", back);
    expect(exported.code).toBe(0);
    expect(exported.main.events()).toEqual([
      { type: "exported", shards: 256, devices: 2 },
    ]);
    expect(await readdir(back)).toHaveLength(256);

    for (const each of processes) {
      const output = each.stdout() + each.stderr();
      expect(output).not.toMatch(/internal_error|pr1_|-token|PRIVATE KEY/);
    }
  });
});
