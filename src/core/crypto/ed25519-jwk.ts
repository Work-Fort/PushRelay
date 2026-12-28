import { calculateJwkThumbprint } from "jose";
import { fromBase64Url, toBase64Url } from "./encoding.js";

export interface Ed25519PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}

/**
 * Reads a public Ed25519 JWK, or returns null if it is anything else. A key with
 * its private part is refused, not stripped: whoever sent it has leaked it.
 */
export function parseEd25519PublicJwk(value: unknown): Ed25519PublicJwk | null {
  if (typeof value !== "object" || value === null || "d" in value) return null;
  const { kty, crv, x } = value as Partial<Record<string, unknown>>;
  if (kty !== "OKP" || crv !== "Ed25519" || typeof x !== "string") return null;
  try {
    const bytes = fromBase64Url(x);
    // Only the canonical spelling, so that a key has just one thumbprint.
    if (bytes.length !== 32 || toBase64Url(bytes) !== x) return null;
  } catch {
    return null;
  }
  return { kty, crv, x };
}

/** RFC 7638 SHA-256 thumbprint, the `jkt` of DPoP. */
export function thumbprintOf(jwk: Ed25519PublicJwk): Promise<string> {
  return calculateJwkThumbprint({ ...jwk }, "sha256");
}
