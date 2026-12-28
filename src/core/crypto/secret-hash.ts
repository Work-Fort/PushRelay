import type { SecretHash } from "../domain/models.js";
import { toBase64Url } from "./encoding.js";

/**
 * Hashes a secret for storage and lookup. A plain SHA-256 is enough only because
 * the relay's secrets are long and random; don't use it for guessable input.
 */
export async function hashSecret(secret: string): Promise<SecretHash> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return toBase64Url(new Uint8Array(digest)) as SecretHash;
}
