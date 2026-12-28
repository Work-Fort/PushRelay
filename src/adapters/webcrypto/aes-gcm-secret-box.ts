import {
  ConfigurationError,
  isKeyId,
  keyIdOf,
  sealedTokenPrefix,
  sealedTokenVersion,
  UnknownKeyError,
  type SealedToken,
  type SecretBoxPort,
} from "../../core/index.js";
import { fromBase64Url, toBase64Url } from "../../core/crypto/encoding.js";

const ivBytes = 12;
const keyBytes = 32;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * AES-256-GCM with a random IV and a keyring. Sealed form:
 * "v2.<key ID>.<iv>.<ciphertext and tag>".
 */
export class AesGcmSecretBox implements SecretBoxPort {
  private constructor(
    readonly activeKeyId: string,
    private readonly activeKey: CryptoKey,
    private readonly keys: ReadonlyMap<string, CryptoKey>,
  ) {}

  /**
   * `keyring` is JSON: {"active":"<key ID>","keys":{"<key ID>":"<key>", ...}},
   * where each key is 32 random bytes as base64url without padding. Errors never
   * say anything of what is in it.
   */
  static async create(keyring: string): Promise<AesGcmSecretBox> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(keyring);
    } catch {
      // The parser's message quotes its input, so it isn't passed on.
      throw new ConfigurationError("encryption keyring is not JSON");
    }
    if (!isObject(parsed) || !isObject(parsed["keys"])) {
      throw new ConfigurationError("encryption keyring has no keys object");
    }
    const entries = Object.entries(parsed["keys"]);
    if (entries.length === 0) {
      throw new ConfigurationError("encryption keyring is empty");
    }
    const keys = new Map<string, CryptoKey>();
    for (const [keyId, key] of entries) {
      if (!isKeyId(keyId)) {
        throw new ConfigurationError("encryption keyring has a bad key ID");
      }
      keys.set(keyId, await importKey(key));
    }
    const active = parsed["active"];
    const activeKey = typeof active === "string" ? keys.get(active) : undefined;
    if (typeof active !== "string" || !activeKey) {
      throw new ConfigurationError(
        "active key of the encryption keyring is not in it",
      );
    }
    return new AesGcmSecretBox(active, activeKey, keys);
  }

  async seal(token: string, context: string): Promise<SealedToken> {
    const iv = crypto.getRandomValues(new Uint8Array(ivBytes));
    const ciphertext = await crypto.subtle.encrypt(
      algorithm(iv, this.activeKeyId, context),
      this.activeKey,
      new TextEncoder().encode(token),
    );
    return (sealedTokenPrefix(this.activeKeyId) +
      [toBase64Url(iv), toBase64Url(new Uint8Array(ciphertext))].join(
        ".",
      )) as SealedToken;
  }

  async open(sealed: SealedToken, context: string): Promise<string> {
    const keyId = keyIdOf(sealed);
    const [, , iv, ciphertext] = sealed.split(".");
    if (keyId === null || !iv || !ciphertext) {
      throw new TypeError("not a sealed token");
    }
    const key = this.keys.get(keyId);
    if (!key) throw new UnknownKeyError(keyId);
    const plaintext = await crypto.subtle.decrypt(
      algorithm(fromBase64Url(iv), keyId, context),
      key,
      fromBase64Url(ciphertext),
    );
    return new TextDecoder().decode(plaintext);
  }
}

async function importKey(key: unknown): Promise<CryptoKey> {
  let raw: Uint8Array<ArrayBuffer> | undefined;
  try {
    if (typeof key === "string") raw = fromBase64Url(key);
  } catch {
    // Handled below, without the cause.
  }
  // Written back, because atob also takes a last character with stray bits.
  if (raw?.length !== keyBytes || toBase64Url(raw) !== key) {
    throw new ConfigurationError(
      "encryption key is not 32 bytes of base64url without padding",
    );
  }
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

function algorithm(
  iv: Uint8Array<ArrayBuffer>,
  keyId: string,
  context: string,
) {
  return {
    name: "AES-GCM",
    iv,
    additionalData: new TextEncoder().encode(
      `${sealedTokenVersion}:${keyId}:${context}`,
    ),
  };
}
