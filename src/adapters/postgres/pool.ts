import { Pool, type PoolConfig } from "pg";

/**
 * A pool whose connections can't hold up a shard for long: a transaction locks
 * its shard, so one of a process that was paused or cut off has to end.
 */
export function createPool(config: PoolConfig): Pool {
  const pool = new Pool({
    connectionTimeoutMillis: 5_000,
    lock_timeout: 5_000,
    statement_timeout: 10_000,
    idle_in_transaction_session_timeout: 10_000,
    ...config,
  });
  // An idle connection was lost, and the pool has already dropped it. Without a
  // listener that would end the process.
  pool.on("error", () => {});
  return pool;
}
