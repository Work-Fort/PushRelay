import { randomUUID } from "node:crypto";
import type { Pool, PoolConfig } from "pg";
import { afterAll, beforeAll, describe, inject } from "vitest";
import {
  createPool,
  migrate,
  PostgresRateLimiter,
  PostgresStore,
} from "../../src/adapters/postgres/index.js";
import {
  createTestRelay,
  handleTestRequest,
} from "../support/relay-under-test.js";
import type { TestRelay } from "../support/test-relay.js";

const url = inject("postgresUrl");

/** `describe`, skipped if there is no PostgreSQL. See global-setup.ts. */
export const describePostgres = describe.skipIf(url === null);

/** Tables of its own, in a new schema, for the tests of the calling `describe`. */
export function setUpPostgres() {
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const pools: Pool[] = [];
  /** Another pool with the same tables, like that of another process. */
  const connect = (config: PoolConfig = {}): Pool => {
    const pool = createPool({
      connectionString: url ?? "",
      options: `-c search_path=${schema}`,
      ...config,
    });
    pools.push(pool);
    return pool;
  };
  let pool: Pool;
  beforeAll(async () => {
    pool = connect();
    await pool.query(`CREATE SCHEMA ${schema}`);
    await migrate(pool);
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await Promise.all(pools.map((each) => each.end()));
  });
  return {
    schema,
    connect,
    pool: () => pool,
    openStore: async () => new PostgresStore(pool),
  };
}

export function createPostgresRelay(
  pool: Pool,
  origin = "https://relay.example.com",
): TestRelay {
  const store = new PostgresStore(pool);
  const rateLimiter = new PostgresRateLimiter(pool);
  return createTestRelay(origin, store, ({ url: target, init }, settings) =>
    handleTestRequest(new Request(target, init), origin, settings, {
      store,
      rateLimiter,
    }),
  );
}
