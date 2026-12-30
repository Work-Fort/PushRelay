import { fromBase64Url, toBase64Url } from "../../core/crypto/encoding.js";
import { isKeyId } from "../../core/index.js";

// What both sides of proto/workfort/pushrelay/token/v1/token.proto need.
export const tokenPath = "/v1/token";
const serviceName = "pushrelay-token";
const protocol = "pushrelay-token-request-v1";
const keyBytes = 48;
const maxKeys = 2;

export type CallerKeyBytes = Uint8Array<ArrayBuffer>;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether it can name an environment or a side, such as "production". */
export const isLabel = (text: string): boolean =>
  /^[a-z0-9][a-z0-9-]{0,62}$/.test(text);

/**
 * Reads {"<key ID>":"<key>", ...} with one or two keys, each 48 random bytes as
 * base64url without padding. `refuse` makes the error from what is wrong, which
 * never says anything of what is in it.
 */
export function readCallerKeys(
  value: Record<string, unknown>,
  refuse: (problem: string) => Error,
): Map<string, CallerKeyBytes> {
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > maxKeys) {
    throw refuse(`must have 1 or ${maxKeys} keys`);
  }
  const keys = new Map<string, CallerKeyBytes>();
  for (const [keyId, key] of entries) {
    if (!isKeyId(keyId)) throw refuse("has a bad key ID");
    let bytes: CallerKeyBytes | null = null;
    try {
      if (typeof key === "string") bytes = fromBase64Url(key);
    } catch {
      // Refused below.
    }
    if (bytes?.byteLength !== keyBytes) throw refuse("has a malformed key");
    keys.set(keyId, bytes);
  }
  return keys;
}

export const importCallerKey = (key: CallerKeyBytes, usage: "sign" | "verify") =>
  crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-384" },
    false,
    [usage],
  );

/** The nine lines that a request's signature is made of. */
export async function signedBytes(request: {
  readonly environment: string;
  readonly kid: string;
  /** Unix time in seconds. */
  readonly time: string;
  readonly nonce: string;
  readonly body: Uint8Array<ArrayBuffer>;
}): Promise<Uint8Array<ArrayBuffer>> {
  const bodyHash = await crypto.subtle.digest("SHA-384", request.body);
  const lines = [
    protocol,
    serviceName,
    request.environment,
    request.kid,
    "POST",
    tokenPath,
    request.time,
    request.nonce,
    toBase64Url(new Uint8Array(bodyHash)),
  ];
  return new TextEncoder().encode(lines.join("\n"));
}
