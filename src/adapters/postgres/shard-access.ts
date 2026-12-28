import type { Pool, PoolClient } from "pg";
import {
  PermissionExpiredError,
  type ClockPort,
  type Permission,
  type Shard,
} from "../../core/index.js";
import { advisoryLockClass, inTransaction } from "./transaction.js";

/**
 * One shard of the tables. Everything that writes to a shard holds its lock until
 * it has committed, so writes to it happen one after the other, like in a Durable
 * Object, and no check can be outdated when its effect is written. The lock ends
 * with the transaction, also if the process dies.
 *
 * A read of a single statement needs no lock: it sees all that has committed.
 */
export class PostgresShardAccess {
  constructor(
    readonly pool: Pool,
    readonly shard: Shard,
    /** What `write` needs until just before it commits, if anything. */
    private readonly permitted?: {
      readonly permission: Permission;
      readonly clock: ClockPort;
    },
  ) {}

  /** Never do anything slow in `work`, such as encryption or a request. */
  write<Result>(work: (client: PoolClient) => Promise<Result>): Promise<Result> {
    return inTransaction(this.pool, async (client) => {
      // By itself, so that the next statement sees what its last holder wrote.
      await client.query("SELECT pg_advisory_xact_lock($1, $2)", [
        advisoryLockClass,
        Number.parseInt(this.shard, 16),
      ]);
      const result = await work(client);
      // As late as possible: waiting for the lock and `work` took time. Throwing
      // rolls everything back.
      if (
        this.permitted &&
        this.permitted.clock.now() >= this.permitted.permission.expiresAt
      ) {
        throw new PermissionExpiredError();
      }
      return result;
    });
  }
}
