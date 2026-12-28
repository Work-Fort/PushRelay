import { describe, expect, it } from "vitest";
import { AesGcmSecretBox } from "../../src/adapters/webcrypto/aes-gcm-secret-box.js";
import {
  ConfigurationError,
  UnknownKeyError,
  type SealedToken,
} from "../../src/core/index.js";
import { keyring, openBox } from "../support/keyrings.js";

const key = "AQEB".repeat(10) + "AQE";
const withPart = (sealed: string, index: number, part: string) =>
  sealed.split(".").with(index, part).join(".") as SealedToken;

describe("AesGcmSecretBox", () => {
  it("opens what it sealed, and never seals the same way twice", async () => {
    const box = await openBox("k1");
    const first = await box.seal("synthetic-token", "fcm");
    const second = await box.seal("synthetic-token", "fcm");
    expect(first).toMatch(/^v2\.k1\.[\w-]{16}\.[\w-]+$/);
    expect(first).not.toContain("synthetic-token");
    expect(second).not.toBe(first);
    expect(await box.open(first, "fcm")).toBe("synthetic-token");
  });

  it("authenticates the version, key ID and context", async () => {
    const sealed = await (await openBox("k1")).seal("synthetic-token", "apns");
    const [, , iv = "", ciphertext = ""] = sealed.split(".");
    const bytes = (text: string) => Buffer.from(text, "base64url");
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes(iv),
        additionalData: Buffer.from("v2:k1:apns"),
      },
      await crypto.subtle.importKey("raw", bytes(key), "AES-GCM", false, [
        "decrypt",
      ]),
      bytes(ciphertext),
    );
    expect(Buffer.from(plaintext).toString()).toBe("synthetic-token");
  });

  it("seals with the active key and opens with every key", async () => {
    const before = await openBox("k1", "k2");
    const after = await openBox("k2", "k1");
    const old = await before.seal("synthetic-token", "fcm");
    const current = await after.seal("synthetic-token", "fcm");
    expect([before.activeKeyId, after.activeKeyId]).toEqual(["k1", "k2"]);
    expect(current).toMatch(/^v2\.k2\./);
    expect(await after.open(old, "fcm")).toBe("synthetic-token");
    expect(await before.open(current, "fcm")).toBe("synthetic-token");
  });

  it("refuses another context and every changed part", async () => {
    const box = await openBox("k1", "k2");
    const sealed = await box.seal("synthetic-token", "fcm");
    const [, , iv = "", ciphertext = ""] = sealed.split(".");
    const flip = (text: string) =>
      (text.startsWith("A") ? "B" : "A") + text.slice(1);
    await expect(box.open(sealed, "apns")).rejects.toThrow();
    for (const changed of [
      withPart(sealed, 0, "v1"),
      withPart(sealed, 1, "k2"),
      withPart(sealed, 1, "k 1"),
      withPart(sealed, 2, flip(iv)),
      withPart(sealed, 3, flip(ciphertext)),
      withPart(sealed, 3, ""),
      `${sealed}.x` as SealedToken,
      "nonsense" as SealedToken,
      "" as SealedToken,
    ]) {
      await expect(box.open(changed, "fcm")).rejects.toThrow();
    }
  });

  it("names a key that it lacks", async () => {
    const sealed = await (await openBox("k3")).seal("synthetic-token", "fcm");
    const error = await (await openBox("k1", "k2"))
      .open(sealed, "fcm")
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(UnknownKeyError);
    expect(error).toMatchObject({ keyId: "k3" });
  });

  it("refuses the same key ID with other bytes", async () => {
    const sealed = await (await openBox("k1")).seal("synthetic-token", "fcm");
    const other = await AesGcmSecretBox.create(
      JSON.stringify({ active: "k1", keys: { k1: "AgIC".repeat(10) + "AgI" } }),
    );
    await expect(other.open(sealed, "fcm")).rejects.toThrow();
  });

  it("takes key IDs of 1 to 32 characters", async () => {
    for (const id of ["a", "2026-12_A", "x".repeat(32), "__proto__"]) {
      const box = await AesGcmSecretBox.create(
        `{"active":"${id}","keys":{"${id}":"${key}"}}`,
      );
      const sealed = await box.seal("synthetic-token", "fcm");
      expect(await box.open(sealed, "fcm")).toBe("synthetic-token");
    }
  });

  const oneKey = (value: unknown, id = "k1") =>
    JSON.stringify({ active: id, keys: { [id]: value } });
  it.each([
    ["an empty text", ""],
    ["a bare key", key],
    ["cut JSON", keyring("k1").slice(0, -2)],
    ["null", "null"],
    ["an array", "[]"],
    ["no keys", JSON.stringify({ active: "k1" })],
    ["keys in an array", JSON.stringify({ active: "0", keys: [key] })],
    ["empty keys", JSON.stringify({ active: "k1", keys: {} })],
    ["no active key", JSON.stringify({ keys: { k1: key } })],
    ["an unknown active key", JSON.stringify({ active: "k2", keys: { k1: key } })],
    ["an inherited active key", JSON.stringify({ active: "toString", keys: { k1: key } })],
    ["an active key that isn't a text", JSON.stringify({ active: 1, keys: { 1: key } })],
    ["an empty key ID", oneKey(key, "")],
    ["a key ID with a dot", oneKey(key, "k.1")],
    ["a key ID with a line break", oneKey(key, "k1\n")],
    ["a key ID of 33 characters", oneKey(key, "x".repeat(33))],
    ["a short key", oneKey(key.slice(0, 42))],
    ["a long key", oneKey(`${key}AQ`)],
    ["a padded key", oneKey(`${key}=`)],
    ["a key with stray bits", oneKey(`${key.slice(0, -1)}F`)],
    ["a key in plain base64", oneKey("+".repeat(42) + "8")],
    ["a key that isn't a text", oneKey(1)],
    ["a bad key that isn't active", JSON.stringify({ active: "k1", keys: { k1: key, k2: "AQEB" } })],
  ])("refuses %s, without quoting it", async (_, bad) => {
    const error: unknown = await AesGcmSecretBox.create(bad).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ConfigurationError);
    const { message, stack, cause } = error as Error;
    expect(cause).toBeUndefined();
    expect(message).toMatch(/^(active key of the )?encryption key(ring)? /);
    for (const secret of ["AQEB", "AQE", "++++"]) {
      expect(message + stack).not.toContain(secret);
    }
  });
});
