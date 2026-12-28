import { describe, expect, it } from "vitest";
import { AesGcmSecretBox } from "../../src/adapters/webcrypto/aes-gcm-secret-box.js";
import type { SealedToken } from "../../src/core/index.js";

// Synthetic keys: 32 equal bytes.
const key = "AQEB".repeat(10) + "AQE";
const otherKey = "AgIC".repeat(10) + "AgI";

describe("AesGcmSecretBox", () => {
  it("opens what it sealed, and never seals the same way twice", async () => {
    const box = await AesGcmSecretBox.create(key);
    const first = await box.seal("synthetic-token", "fcm");
    const second = await box.seal("synthetic-token", "fcm");
    expect(first).not.toContain("synthetic-token");
    expect(second).not.toBe(first);
    expect(await box.open(first, "fcm")).toBe("synthetic-token");
  });

  it("refuses another context, another key and a changed value", async () => {
    const box = await AesGcmSecretBox.create(key);
    const other = await AesGcmSecretBox.create(otherKey);
    const sealed = await box.seal("synthetic-token", "fcm");
    const [version, iv, ciphertext = ""] = sealed.split(".");
    const flipped = (ciphertext.startsWith("A") ? "B" : "A") + ciphertext.slice(1);
    await expect(box.open(sealed, "apns")).rejects.toThrow();
    await expect(other.open(sealed, "fcm")).rejects.toThrow();
    await expect(
      box.open([version, iv, flipped].join(".") as SealedToken, "fcm"),
    ).rejects.toThrow();
    await expect(box.open("nonsense" as SealedToken, "fcm")).rejects.toThrow();
  });

  it.each(["AQEB", "not base64url!"])("refuses the key %j", async (bad) => {
    await expect(AesGcmSecretBox.create(bad)).rejects.toThrow(/encryption key/);
  });
});
