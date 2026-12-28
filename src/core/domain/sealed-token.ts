import type { SealedToken } from "./models.js";

/**
 * The part of a sealed token's format that isn't secret:
 * "v2.<key ID>.<iv>.<ciphertext and tag>". Stores compare only the prefix.
 */
export const sealedTokenVersion = "v2";

export const isKeyId = (text: string): boolean =>
  /^[A-Za-z0-9_-]{1,32}$/.test(text);

/** What every token sealed with this key starts with, and no other does. */
export const sealedTokenPrefix = (keyId: string): string =>
  `${sealedTokenVersion}.${keyId}.`;

/** The ID of the key that sealed a token, or null if it isn't a sealed token. */
export function keyIdOf(sealed: SealedToken): string | null {
  const [version, keyId = "", iv, ciphertext, ...rest] = sealed.split(".");
  return version === sealedTokenVersion &&
    isKeyId(keyId) &&
    iv &&
    ciphertext &&
    rest.length === 0
    ? keyId
    : null;
}
