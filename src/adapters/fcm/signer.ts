import { importPKCS8, SignJWT } from "jose";
import { ConfigurationError } from "../../core/index.js";

/** The claims of a JWT that asks Google for an access token (RFC 7523). */
export interface AssertionClaims {
  readonly iss: string;
  readonly scope: string;
  readonly aud: string;
  readonly iat: number;
  readonly exp: number;
}

/**
 * Whoever holds the private key of the service account. The relay only needs its
 * signatures, so the key can stay in a KMS or a separate signing service: then
 * implement this with calls to it.
 */
export interface FcmSigner {
  /** The Firebase project that is sent to. */
  readonly projectId: string;
  /** The service account that signs. */
  readonly clientEmail: string;
  /**
   * Returns the claims as a compact JWS, signed with RS256. Has to give up when
   * `signal` aborts. A ConfigurationError means that it won't work later either;
   * every other error counts as a temporary outage.
   */
  sign(claims: AssertionClaims, signal: AbortSignal): Promise<string>;
}

/**
 * Signs in this process, with the JSON key file of a Google service account. The
 * file's URLs are ignored: the relay only ever talks to Google's fixed origins.
 * Throws a ConfigurationError if the file can't be read.
 */
export function createServiceAccountSigner(json: string): FcmSigner {
  let file: Record<string, unknown> | null;
  try {
    file = JSON.parse(json);
  } catch {
    // Without the cause, whose message quotes the text.
    throw new ConfigurationError("service account is not JSON");
  }
  const read = (name: string): string => {
    const value = file?.[name];
    if (typeof value !== "string" || value === "") {
      throw new ConfigurationError(`service account has no ${name}`);
    }
    return value;
  };
  const projectId = read("project_id");
  const clientEmail = read("client_email");
  const privateKey = read("private_key");
  const privateKeyId = read("private_key_id");
  return {
    projectId,
    clientEmail,
    sign: async (claims) => {
      let key: CryptoKey;
      try {
        key = await importPKCS8(privateKey, "RS256");
      } catch {
        throw new ConfigurationError(
          "service account has an unusable private_key",
        );
      }
      return new SignJWT({ ...claims })
        .setProtectedHeader({ alg: "RS256", typ: "JWT", kid: privateKeyId })
        .sign(key);
    },
  };
}
