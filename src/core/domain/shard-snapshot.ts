import type { Provider, SealedToken, SecretHash, Shard } from "./models.js";
import { isKeyId, keyIdOf } from "./sealed-token.js";

/**
 * Everything that one shard stores, as JSON, to move it to another store. It has
 * no secret in the clear: credentials, wake tokens, handles and challenges are
 * hashes, and provider tokens are sealed with the relay's keyring, which isn't
 * in here. Times are milliseconds since the Unix epoch.
 *
 * Change `shardSnapshotVersion` with anything that an older reader would
 * misunderstand.
 */
export interface ShardSnapshot {
  readonly schema_version: typeof shardSnapshotVersion;
  readonly shard: Shard;
  readonly devices: readonly DeviceRecord[];
  /** IDs of devices that were revoked, and that no import may bring back. */
  readonly revoked_devices: readonly string[];
  readonly pending_proofs: readonly PendingProofRecord[];
  readonly registrations: readonly RegistrationRecord[];
  readonly wakes: readonly WakeRecord[];
  readonly used_proofs: readonly UsedProofRecord[];
  readonly key_rotation_state: KeyRotationRecord | null;
}

export const shardSnapshotVersion = 1;

export interface DeviceRecord {
  readonly device_id: string;
  readonly credential_hash: SecretHash;
  readonly provider: Provider;
  readonly provider_generation: number;
  readonly sealed_token: SealedToken;
  readonly gone: boolean;
}

export interface PendingProofRecord {
  readonly handle_hash: SecretHash;
  readonly challenge_hash: SecretHash;
  readonly purpose: "enrollment" | "rotation";
  /** Only of an enrollment. */
  readonly provider: Provider | null;
  /** Only of a rotation, like `from_generation`. */
  readonly device_id: string | null;
  readonly from_generation: number | null;
  readonly sealed_token: SealedToken;
  readonly expires_at: number;
}

export interface RegistrationRecord {
  readonly registration_id: string;
  readonly generation: number;
  readonly device_id: string;
  readonly wake_token_hash: SecretHash;
  readonly sender_key_thumbprint: string;
  readonly expires_at: number;
}

export interface WakeRecord {
  readonly registration_id: string;
  readonly key_hash: SecretHash;
  readonly attempt_id: string;
  readonly accepted: boolean;
  readonly lease_expires_at: number;
  readonly key_expires_at: number;
}

export interface UsedProofRecord {
  readonly proof_hash: SecretHash;
  readonly expires_at: number;
}

export interface KeyRotationRecord {
  readonly target_kid: string;
  readonly status: "in_progress" | "complete" | "blocked";
  readonly devices_remaining: number;
  readonly pending_remaining: number;
  readonly failed_rows: number;
  readonly unknown_kids: readonly string[];
  readonly updated_at: number;
  readonly completed_at: number | null;
  readonly position_table: "pending_proofs" | "devices" | null;
  readonly position_key: string | null;
}

/** The message says where the problem is, and never what is there. */
export class SnapshotError extends Error {
  override readonly name = "SnapshotError";
}

type Check = (value: unknown) => boolean;
type Checks = Readonly<Record<string, Check>>;

const matches =
  (pattern: RegExp): Check =>
  (value) =>
    typeof value === "string" && pattern.test(value);
const oneOf =
  (...values: unknown[]): Check =>
  (value) =>
    values.includes(value);
const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);

/** Base64url of 32 bytes. None of the relay's tokens looks like that. */
const hash = matches(/^[A-Za-z0-9_-]{43}$/);
/** Strict, so that no secret passes for an ID. */
const id = matches(
  /^(?:[a-z]{1,8}_)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
);
const count: Check = (value) => Number.isSafeInteger(value) && Number(value) >= 0;
const generation: Check = (value) => count(value) && value !== 0;
const flag = oneOf(true, false);
const provider = oneOf("fcm", "apns");
const keyId: Check = (value) => typeof value === "string" && isKeyId(value);
const sealed: Check = (value) =>
  matches(/^[A-Za-z0-9_.-]+$/)(value) && keyIdOf(value as SealedToken) !== null;

const deviceChecks: Checks = {
  device_id: id,
  credential_hash: hash,
  provider,
  provider_generation: generation,
  sealed_token: sealed,
  gone: flag,
};
const pendingChecks: Checks = {
  handle_hash: hash,
  challenge_hash: hash,
  purpose: oneOf("enrollment", "rotation"),
  provider: orNull(provider),
  device_id: orNull(id),
  from_generation: orNull(generation),
  sealed_token: sealed,
  expires_at: count,
};
const registrationChecks: Checks = {
  registration_id: id,
  generation,
  device_id: id,
  wake_token_hash: hash,
  sender_key_thumbprint: hash,
  expires_at: count,
};
const wakeChecks: Checks = {
  registration_id: id,
  key_hash: hash,
  attempt_id: id,
  accepted: flag,
  lease_expires_at: count,
  key_expires_at: count,
};
const usedProofChecks: Checks = { proof_hash: hash, expires_at: count };
const keyRotationChecks: Checks = {
  target_kid: keyId,
  status: oneOf("in_progress", "complete", "blocked"),
  devices_remaining: count,
  pending_remaining: count,
  failed_rows: count,
  unknown_kids: (value) => Array.isArray(value) && value.every(keyId),
  updated_at: count,
  completed_at: orNull(count),
  position_table: oneOf("pending_proofs", "devices", null),
  position_key: orNull((value) => hash(value) || id(value)),
};

/**
 * Checks a snapshot of this shard, also before one is given out: a store that
 * holds anything unsealed must not export it. Unknown fields are refused too.
 */
export function parseShardSnapshot(value: unknown, shard: Shard): ShardSnapshot {
  // Before the rest, which may look different in another version.
  if (!isObject(value) || value["schema_version"] !== shardSnapshotVersion) {
    throw new SnapshotError("unsupported schema_version");
  }
  if (value["shard"] !== shard) throw new SnapshotError("another shard");
  checkFields(
    value,
    {
      schema_version: () => true,
      shard: () => true,
      devices: Array.isArray,
      revoked_devices: (ids) => Array.isArray(ids) && ids.every(id),
      pending_proofs: Array.isArray,
      registrations: Array.isArray,
      wakes: Array.isArray,
      used_proofs: Array.isArray,
      key_rotation_state: orNull(isObject),
    },
    "snapshot",
  );
  // From here on it has these fields, but their rows are still unchecked.
  const snapshot = value as unknown as ShardSnapshot;
  checkRows(snapshot.devices, deviceChecks, "devices");
  checkRows(snapshot.pending_proofs, pendingChecks, "pending_proofs");
  checkRows(snapshot.registrations, registrationChecks, "registrations");
  checkRows(snapshot.wakes, wakeChecks, "wakes");
  checkRows(snapshot.used_proofs, usedProofChecks, "used_proofs");
  if (snapshot.key_rotation_state) {
    checkFields(
      snapshot.key_rotation_state,
      keyRotationChecks,
      "key_rotation_state",
    );
  }
  checkRelations(snapshot);
  return snapshot;
}

function checkRelations(snapshot: ShardSnapshot): void {
  const { devices, pending_proofs, registrations, wakes } = snapshot;
  const deviceIds = unique(devices, (row) => row.device_id, "devices");
  unique(devices, (row) => row.credential_hash, "devices");
  unique(snapshot.revoked_devices, (revoked) => revoked, "revoked_devices");
  unique(pending_proofs, (row) => row.handle_hash, "pending_proofs");
  unique(registrations, (row) => row.registration_id, "registrations");
  unique(registrations, (row) => row.wake_token_hash, "registrations");
  unique(wakes, (row) => `${row.registration_id} ${row.key_hash}`, "wakes");
  unique(snapshot.used_proofs, (row) => row.proof_hash, "used_proofs");

  for (const [index, row] of pending_proofs.entries()) {
    const valid =
      row.purpose === "enrollment"
        ? row.provider !== null &&
          row.device_id === null &&
          row.from_generation === null
        : row.provider === null &&
          row.device_id !== null &&
          deviceIds.has(row.device_id) &&
          row.from_generation !== null;
    if (!valid) throw new SnapshotError(`invalid pending_proofs[${index}]`);
  }
  for (const [index, row] of registrations.entries()) {
    if (!deviceIds.has(row.device_id)) {
      throw new SnapshotError(`registrations[${index}] has no device`);
    }
  }
  // A wake may be left over from a registration that has expired.
}

/** The snapshot without what belongs to devices that either side has revoked. */
export function withoutRevoked(
  snapshot: ShardSnapshot,
  revokedHere: readonly string[],
): ShardSnapshot {
  const revoked = new Set([...snapshot.revoked_devices, ...revokedHere]);
  const isLeft = (row: { readonly device_id: string | null }) =>
    row.device_id === null || !revoked.has(row.device_id);
  const ended = new Set(
    snapshot.registrations
      .filter((row) => !isLeft(row))
      .map((row) => row.registration_id),
  );
  return {
    ...snapshot,
    devices: snapshot.devices.filter(isLeft),
    revoked_devices: [...revoked],
    pending_proofs: snapshot.pending_proofs.filter(isLeft),
    registrations: snapshot.registrations.filter(isLeft),
    wakes: snapshot.wakes.filter((row) => !ended.has(row.registration_id)),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkRows(rows: readonly unknown[], checks: Checks, name: string) {
  for (const [index, row] of rows.entries()) {
    checkFields(row, checks, `${name}[${index}]`);
  }
}

function checkFields(value: unknown, checks: Checks, path: string): void {
  if (!isObject(value)) throw new SnapshotError(`${path} is not an object`);
  for (const [field, check] of Object.entries(checks)) {
    if (!Object.hasOwn(value, field) || !check(value[field])) {
      throw new SnapshotError(`invalid ${path}.${field}`);
    }
  }
  // The name of such a field could itself be something secret.
  if (Object.keys(value).length !== Object.keys(checks).length) {
    throw new SnapshotError(`unknown field in ${path}`);
  }
}

function unique<Row>(
  rows: readonly Row[],
  keyOf: (row: Row) => string,
  name: string,
): Set<string> {
  const keys = new Set(rows.map(keyOf));
  if (keys.size !== rows.length) throw new SnapshotError(`duplicate in ${name}`);
  return keys;
}
