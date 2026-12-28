import type { Pool } from "pg";
import { advisoryLockClass, inTransaction, migrationLock } from "./transaction.js";

/**
 * Applied in order, each once. Never change one that was released: append.
 *
 * Texts have the "C" collation, so that they compare by bytes like in SQLite,
 * whatever the database's locale is. The rewrap's key ranges depend on it.
 */
const migrations: readonly string[] = [
  `
  CREATE TABLE devices (
    shard TEXT COLLATE "C" NOT NULL CHECK (shard ~ '^[0-9a-f]{2}$'),
    device_id TEXT COLLATE "C" NOT NULL,
    credential_hash TEXT COLLATE "C" NOT NULL,
    provider TEXT NOT NULL,
    provider_generation BIGINT NOT NULL,
    sealed_token TEXT COLLATE "C" NOT NULL,
    gone BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (shard, device_id),
    UNIQUE (shard, credential_hash)
  );
  -- Long enough for the version and key ID, so that the devices that a key
  -- didn't seal are found without reading the others.
  CREATE INDEX devices_key ON devices (shard, substr(sealed_token, 1, 36));

  -- Only IDs, so that no import brings a revoked device back.
  CREATE TABLE revoked_devices (
    shard TEXT COLLATE "C" NOT NULL CHECK (shard ~ '^[0-9a-f]{2}$'),
    device_id TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY (shard, device_id)
  );

  -- provider is set for an enrollment, device_id and from_generation for a
  -- rotation.
  CREATE TABLE pending_proofs (
    shard TEXT COLLATE "C" NOT NULL CHECK (shard ~ '^[0-9a-f]{2}$'),
    handle_hash TEXT COLLATE "C" NOT NULL,
    challenge_hash TEXT COLLATE "C" NOT NULL,
    purpose TEXT NOT NULL,
    provider TEXT,
    device_id TEXT COLLATE "C",
    from_generation BIGINT,
    sealed_token TEXT COLLATE "C" NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (shard, handle_hash)
  );
  CREATE INDEX pending_proofs_device ON pending_proofs (shard, device_id);
  CREATE INDEX pending_proofs_expiry ON pending_proofs (shard, expires_at);
  CREATE INDEX pending_proofs_key
    ON pending_proofs (shard, substr(sealed_token, 1, 36));

  CREATE TABLE registrations (
    shard TEXT COLLATE "C" NOT NULL CHECK (shard ~ '^[0-9a-f]{2}$'),
    registration_id TEXT COLLATE "C" NOT NULL,
    generation BIGINT NOT NULL,
    device_id TEXT COLLATE "C" NOT NULL,
    wake_token_hash TEXT COLLATE "C" NOT NULL,
    sender_key_thumbprint TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (shard, registration_id),
    UNIQUE (shard, wake_token_hash)
  );
  CREATE INDEX registrations_device ON registrations (shard, device_id);
  CREATE INDEX registrations_expiry ON registrations (shard, expires_at);

  CREATE TABLE wakes (
    shard TEXT COLLATE "C" NOT NULL CHECK (shard ~ '^[0-9a-f]{2}$'),
    registration_id TEXT COLLATE "C" NOT NULL,
    key_hash TEXT COLLATE "C" NOT NULL,
    attempt_id TEXT NOT NULL,
    accepted BOOLEAN NOT NULL,
    lease_expires_at BIGINT NOT NULL,
    key_expires_at BIGINT NOT NULL,
    PRIMARY KEY (shard, registration_id, key_hash)
  );
  CREATE INDEX wakes_expiry ON wakes (shard, key_expires_at);

  CREATE TABLE used_proofs (
    shard TEXT COLLATE "C" NOT NULL CHECK (shard ~ '^[0-9a-f]{2}$'),
    proof_hash TEXT COLLATE "C" NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (shard, proof_hash)
  );
  CREATE INDEX used_proofs_expiry ON used_proofs (shard, expires_at);

  -- The checkpoint of a shard, and after which row its current pass goes on.
  CREATE TABLE key_rotation_state (
    shard TEXT COLLATE "C" PRIMARY KEY CHECK (shard ~ '^[0-9a-f]{2}$'),
    target_kid TEXT NOT NULL,
    status TEXT NOT NULL,
    devices_remaining BIGINT NOT NULL,
    pending_remaining BIGINT NOT NULL,
    failed_rows BIGINT NOT NULL,
    unknown_kids TEXT[] NOT NULL,
    updated_at BIGINT NOT NULL,
    completed_at BIGINT,
    position_table TEXT,
    position_key TEXT
  );

  -- One row: the shard that a sweep did last.
  CREATE TABLE key_rotation_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    shard TEXT NOT NULL CHECK (shard ~ '^[0-9a-f]{2}$')
  );

  CREATE TABLE rate_limits (
    bucket TEXT COLLATE "C" NOT NULL,
    key TEXT COLLATE "C" NOT NULL,
    used BIGINT NOT NULL,
    ends_at BIGINT NOT NULL,
    PRIMARY KEY (bucket, key)
  );
  CREATE INDEX rate_limits_expiry ON rate_limits (ends_at);
  `,
];

/**
 * Creates or updates the tables, in the first schema of the search path. Safe to
 * call at every start, also from several processes at once.
 */
export async function migrate(pool: Pool): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [
      advisoryLockClass,
      migrationLock,
    ]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version INTEGER PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
    );
    const { rows } = await client.query<{ version: number }>(
      "SELECT coalesce(max(version), 0) AS version FROM schema_migrations",
    );
    const applied = rows[0]?.version ?? 0;
    for (const [index, statements] of migrations.entries()) {
      const version = index + 1;
      if (version <= applied) continue;
      await client.query(statements);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [
        version,
      ]);
    }
  });
}

/**
 * Whether the tables are at least as new as this code needs, on a server that
 * takes writes. A newer schema is fine: the next version is being rolled out.
 */
export async function isSchemaReady(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query<{ ready: boolean }>(
    `SELECT NOT pg_is_in_recovery() AND coalesce(max(version), 0) >= $1 AS ready
     FROM schema_migrations`,
    [migrations.length],
  );
  return rows[0]?.ready === true;
}
