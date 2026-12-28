import { describe, expect, it } from "vitest";
import {
  createOpaqueToken,
  parseShardSnapshot,
  SnapshotError,
  type Shard,
} from "../../src/core/index.js";

const shard = "0a" as Shard;
const hash = (letter: string) => letter.repeat(43);
const uuid = (digit: number) => `00000000-0000-4000-8000-00000000000${digit}`;
const sealed = "v2.k1.aXY.Y2lwaGVydGV4dA";

const device = {
  device_id: `dev_${uuid(1)}`,
  credential_hash: hash("a"),
  provider: "fcm",
  provider_generation: 2,
  sealed_token: sealed,
  gone: false,
};
const enrollment = {
  handle_hash: hash("b"),
  challenge_hash: hash("c"),
  purpose: "enrollment",
  provider: "apns",
  device_id: null,
  from_generation: null,
  sealed_token: sealed,
  expires_at: 1,
};
const registration = {
  registration_id: `reg_${uuid(2)}`,
  generation: 1,
  device_id: device.device_id,
  wake_token_hash: hash("d"),
  sender_key_thumbprint: hash("e"),
  expires_at: 1,
};
const wake = {
  registration_id: registration.registration_id,
  key_hash: hash("f"),
  attempt_id: uuid(3),
  accepted: true,
  lease_expires_at: 1,
  key_expires_at: 2,
};
const rotationState = {
  target_kid: "k1",
  status: "in_progress",
  devices_remaining: 1,
  pending_remaining: 0,
  failed_rows: 0,
  unknown_kids: ["k3"],
  updated_at: 1,
  completed_at: null,
  position_table: "devices",
  position_key: device.device_id,
};
const snapshot = {
  schema_version: 1,
  shard,
  devices: [device],
  revoked_devices: [`dev_${uuid(4)}`],
  pending_proofs: [
    enrollment,
    {
      ...enrollment,
      handle_hash: hash("g"),
      purpose: "rotation",
      provider: null,
      device_id: device.device_id,
      from_generation: 2,
    },
  ],
  registrations: [registration],
  wakes: [wake],
  used_proofs: [{ proof_hash: hash("h"), expires_at: 1 }],
  key_rotation_state: rotationState,
};

describe("parseShardSnapshot", () => {
  it("accepts a valid snapshot", () => {
    expect(parseShardSnapshot(snapshot, shard)).toEqual(snapshot);
  });

  const secret = createOpaqueToken(shard);
  it.each<[string, unknown, string]>([
    ["text", JSON.stringify(snapshot), "schema_version"],
    ["no version", { ...snapshot, schema_version: undefined }, "schema_version"],
    ["another version", { ...snapshot, schema_version: "1" }, "schema_version"],
    ["another shard", { ...snapshot, shard: "0b" }, "another shard"],
    ["a missing table", { ...snapshot, wakes: undefined }, "snapshot.wakes"],
    ["an unknown field", { ...snapshot, [secret]: 1 }, "unknown field"],
    [
      "an unknown field in a row",
      { ...snapshot, devices: [{ ...device, provider_token: secret }] },
      "unknown field in devices[0]",
    ],
    [
      "a credential instead of its hash",
      { ...snapshot, devices: [{ ...device, credential_hash: secret }] },
      "devices[0].credential_hash",
    ],
    [
      "a wake token instead of its hash",
      { ...snapshot, registrations: [{ ...registration, wake_token_hash: secret }] },
      "registrations[0].wake_token_hash",
    ],
    [
      "a secret as an ID",
      { ...snapshot, wakes: [{ ...wake, attempt_id: secret }] },
      "wakes[0].attempt_id",
    ],
    [
      "a token of an old format",
      { ...snapshot, devices: [{ ...device, sealed_token: "v1.aXY.dGV4dA" }] },
      "devices[0].sealed_token",
    ],
    [
      "a fraction",
      { ...snapshot, devices: [{ ...device, provider_generation: 1.5 }] },
      "devices[0].provider_generation",
    ],
    ["a duplicate", { ...snapshot, wakes: [wake, wake] }, "duplicate in wakes"],
    ["a grant without a device", { ...snapshot, devices: [], pending_proofs: [] }, "no device"],
    [
      "a mixed pending proof",
      { ...snapshot, pending_proofs: [{ ...enrollment, from_generation: 1 }] },
      "pending_proofs[0]",
    ],
    [
      "an invalid checkpoint",
      { ...snapshot, key_rotation_state: { ...rotationState, status: "done" } },
      "key_rotation_state.status",
    ],
  ])("refuses %s, and says only where", (_name, value, where) => {
    let error: unknown;
    try {
      parseShardSnapshot(value, shard);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(SnapshotError);
    expect(String(error)).toContain(where);
    expect(String(error)).not.toContain(secret);
  });
});
