import type { SealedToken } from "../domain/models.js";

/** Authenticated encryption (AES-GCM) of provider tokens at rest. */
export interface SecretBoxPort {
  /**
   * `context` is authenticated but not stored: `open` fails unless it gets the
   * same one. Use something that never changes for the token, like its provider.
   */
  seal(token: string, context: string): Promise<SealedToken>;
  /** Throws if the value was changed, or sealed with another key or context. */
  open(sealed: SealedToken, context: string): Promise<string>;
}
