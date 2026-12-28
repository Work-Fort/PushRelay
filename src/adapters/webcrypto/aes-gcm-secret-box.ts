import {
  ConfigurationError,
  type SealedToken,
  type SecretBoxPort,
} from "../../core/index.js";
import { fromBase64Url, toBase64Url } from "../../core/crypto/encoding.js";

const version = "v1";
const ivBytes = 12;

/** AES-256-GCM with a random IV. Sealed form: "v1.<iv>.<ciphertext and tag>". */
export class AesGcmSecretBox implements SecretBoxPort {
  private constructor(private readonly key: CryptoKey) {}

  /** `key` is 32 random bytes as base64url without padding. */
  static async create(key: string): Promise<AesGcmSecretBox> {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = fromBase64Url(key);
    } catch {
      throw new ConfigurationError("encryption key is not base64url");
    }
    if (raw.length !== 32) {
      throw new ConfigurationError("encryption key must have 32 bytes");
    }
    return new AesGcmSecretBox(
      await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]),
    );
  }

  async seal(token: string, context: string): Promise<SealedToken> {
    const iv = crypto.getRandomValues(new Uint8Array(ivBytes));
    const ciphertext = await crypto.subtle.encrypt(
      this.#algorithm(iv, context),
      this.key,
      new TextEncoder().encode(token),
    );
    return [
      version,
      toBase64Url(iv),
      toBase64Url(new Uint8Array(ciphertext)),
    ].join(".") as SealedToken;
  }

  async open(sealed: SealedToken, context: string): Promise<string> {
    const [prefix, iv, ciphertext, ...rest] = sealed.split(".");
    if (prefix !== version || !iv || !ciphertext || rest.length > 0) {
      throw new TypeError("not a sealed token");
    }
    const plaintext = await crypto.subtle.decrypt(
      this.#algorithm(fromBase64Url(iv), context),
      this.key,
      fromBase64Url(ciphertext),
    );
    return new TextDecoder().decode(plaintext);
  }

  #algorithm(iv: Uint8Array<ArrayBuffer>, context: string) {
    return {
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(`${version}:${context}`),
    };
  }
}
