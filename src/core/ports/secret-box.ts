import type { SealedToken } from "../domain/models.js";

/**
 * Authenticated encryption (AES-GCM) of provider tokens at rest, with a keyring:
 * one active key that seals, and any number that can still open.
 */
export interface SecretBoxPort {
  /** The ID of the key that `seal` uses. Not a secret. */
  readonly activeKeyId: string;
  /**
   * `context` is authenticated but not stored: `open` fails unless it gets the
   * same one. Use something that never changes for the token, like its provider.
   */
  seal(token: string, context: string): Promise<SealedToken>;
  /**
   * Throws an UnknownKeyError if the keyring lacks the token's key, and another
   * error if the value was changed or sealed with another context.
   */
  open(sealed: SealedToken, context: string): Promise<string>;
}
