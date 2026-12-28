import type { Pool, PoolClient } from "pg";

/** Keeps this relay's advisory locks apart from others in the same database. */
export const advisoryLockClass = 0x70757368;
/** The shards have 0 to 255. */
export const migrationLock = 256;

/**
 * Runs `work` in one transaction, which is rolled back if it throws.
 *
 * READ COMMITTED, whatever the database's default is: each statement then sees
 * what was committed before it began. After waiting for a lock that is what the
 * lock's last holder wrote, while a stricter level would go on with a snapshot
 * from before the wait.
 */
export async function inTransaction<Result>(
  pool: Pool,
  work: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
  const client = await pool.connect();
  // Without a listener, losing the connection between two queries would end the
  // process. The next query fails anyway.
  const ignore = () => {};
  client.on("error", ignore);
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.off("error", ignore);
    client.release(broken);
  }
}
