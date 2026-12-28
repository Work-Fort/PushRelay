import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** Null if there is no PostgreSQL to test with. */
    postgresUrl: string | null;
  }
}

/**
 * Finds a real PostgreSQL for the tests: that of POSTGRES_URL, else a temporary
 * one if `initdb` and `postgres` are installed. Without either the tests are
 * skipped, except in CI, where that would hide that they never ran.
 */
export default async function setUp(project: TestProject) {
  const url = process.env["POSTGRES_URL"];
  if (url) {
    project.provide("postgresUrl", url);
    return undefined;
  }
  // PostgreSQL refuses to run as root.
  if (process.getuid?.() !== 0 && isInstalled("initdb") && isInstalled("postgres")) {
    const server = await startTemporaryServer();
    project.provide("postgresUrl", server.url);
    return server.stop;
  }
  const reason =
    "POSTGRES_URL is not set, and no local PostgreSQL can be started";
  if (process.env["CI"]) throw new Error(reason);
  console.warn(`Skipping the PostgreSQL tests: ${reason}. See README.md.`);
  project.provide("postgresUrl", null);
  return undefined;
}

const isInstalled = (command: string) =>
  spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;

/** Reachable only through a socket in a directory of this user. */
async function startTemporaryServer() {
  const directory = await mkdtemp(join(tmpdir(), "push-relay-pg-"));
  const data = join(directory, "data");
  const initdb = spawnSync(
    "initdb",
    ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-sync"],
    { encoding: "utf8" },
  );
  if (initdb.status !== 0) {
    await rm(directory, { recursive: true, force: true });
    throw new Error(`initdb failed: ${initdb.stderr}`);
  }
  const server = spawn(
    "postgres",
    ["-D", data, "-k", directory, "-c", "listen_addresses=", "-c", "fsync=off"],
    { stdio: "ignore" },
  );
  const stop = async () => {
    if (server.exitCode === null) {
      const exited = once(server, "exit");
      // A fast shutdown, which doesn't wait for connections.
      server.kill("SIGINT");
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  };
  const url = `postgres://postgres@/postgres?host=${encodeURIComponent(directory)}`;
  for (let attempt = 0; attempt < 100 && server.exitCode === null; attempt++) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.end();
      return { url, stop };
    } catch {
      await sleep(100);
    }
  }
  await stop();
  throw new Error("the temporary PostgreSQL did not start");
}
