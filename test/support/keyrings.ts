import { AesGcmSecretBox } from "../../src/adapters/webcrypto/aes-gcm-secret-box.js";

// Synthetic keys: 32 equal bytes each.
const syntheticKeys = {
  k1: "AQEB".repeat(10) + "AQE",
  k2: "AgIC".repeat(10) + "AgI",
  k3: "AwMD".repeat(10) + "AwM",
  // IDs that a careless comparison would take for each other.
  k_1: "BAQE".repeat(10) + "BAQ",
  kx1: "BQUF".repeat(10) + "BQU",
  K_1: "BgYG".repeat(10) + "BgY",
};

export type KeyId = keyof typeof syntheticKeys;

/** A value for PROVIDER_TOKEN_KEYS. The active key comes first. */
export const keyring = (active: KeyId, ...others: KeyId[]): string =>
  JSON.stringify({
    active,
    keys: Object.fromEntries(
      [active, ...others].map((id) => [id, syntheticKeys[id]]),
    ),
  });

export const openBox = (active: KeyId, ...others: KeyId[]) =>
  AesGcmSecretBox.create(keyring(active, ...others));
