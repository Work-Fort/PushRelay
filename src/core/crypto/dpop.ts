import { importJWK, jwtVerify } from "jose";
import { RelayError } from "../domain/errors.js";
import type { EpochMillis } from "../domain/models.js";
import {
  parseEd25519PublicJwk,
  thumbprintOf,
  type Ed25519PublicJwk,
} from "./ed25519-jwk.js";
import { hashSecret } from "./secret-hash.js";

export const proofMaxAgeSeconds = 60;
export const proofMaxFutureSkewSeconds = 5;

const maxProofLength = 4096;
const maxJtiLength = 256;

export interface ExpectedProof {
  readonly accessToken: string;
  readonly method: string;
  /** The exact URL, from configuration. */
  readonly url: string;
  readonly now: EpochMillis;
}

export interface VerifiedProof {
  /** Thumbprint of the key that signed the proof. */
  readonly thumbprint: string;
  readonly jti: string;
  /** From then on the proof is too old to be accepted. */
  readonly expiresAt: EpochMillis;
}

/**
 * Checks an RFC 9449 proof by itself. The caller still has to compare the
 * thumbprint with the key that the token is bound to, and to claim the jti.
 * Throws `invalid_dpop_proof`, whatever is wrong.
 */
export async function verifyDpopProof(
  proof: string,
  expected: ExpectedProof,
): Promise<VerifiedProof> {
  const refused = () => new RelayError("invalid_dpop_proof");
  if (proof.length > maxProofLength) throw refused();

  let jwk: Ed25519PublicJwk | null = null;
  const verified = await jwtVerify(
    proof,
    async (header) => {
      jwk = parseEd25519PublicJwk(header.jwk);
      if (!jwk || header.typ !== "dpop+jwt") throw refused();
      return importJWK({ ...(jwk as Ed25519PublicJwk) }, "EdDSA");
    },
    { algorithms: ["EdDSA"], currentDate: new Date(expected.now) },
  ).catch(() => {
    throw refused();
  });
  if (!jwk) throw refused();

  const { htm, htu, ath, iat, jti } = verified.payload;
  const nowSeconds = Math.floor(expected.now / 1000);
  if (
    htm !== expected.method ||
    htu !== expected.url ||
    ath !== (await hashSecret(expected.accessToken)) ||
    typeof iat !== "number" ||
    !(iat >= nowSeconds - proofMaxAgeSeconds) ||
    !(iat <= nowSeconds + proofMaxFutureSkewSeconds) ||
    typeof jti !== "string" ||
    jti.length === 0 ||
    jti.length > maxJtiLength
  ) {
    throw refused();
  }
  return {
    thumbprint: await thumbprintOf(jwk),
    jti,
    // Accepted during the whole last second.
    expiresAt: Math.ceil((iat + proofMaxAgeSeconds + 1) * 1000),
  };
}
