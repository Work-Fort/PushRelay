import { fromBase64Url } from "../../core/crypto/encoding.js";
import { importCallerKey, signedBytes } from "../fcm/token-protocol.js";
import type { BrokerConfig } from "./config.js";

const authorizationHeader =
  /^PushRelay-HMAC-SHA384 v=1,kid=([A-Za-z0-9_-]{1,32}),ts=(\d{1,12}),nonce=([A-Za-z0-9_-]{32}),sig=([A-Za-z0-9_-]{64})$/;

export interface AuthenticatedCaller {
  readonly side: string;
  readonly kid: string;
  /** When it was signed, in Unix seconds. */
  readonly time: number;
  /** 24 bytes as base64url, so there is only one way to write it. */
  readonly nonce: string;
}

/** Checks who signed a request. Whether that is recent and new comes after. */
export class CallerAuthenticator {
  /** For unknown key IDs, which so take as long as a wrong signature. */
  readonly #nobodysKey = crypto.getRandomValues(new Uint8Array(48));

  constructor(
    private readonly config: Pick<BrokerConfig, "environment" | "callers">,
  ) {}

  /** Null for every kind of failure, so that nobody can tell them apart. */
  async authenticate(
    authorization: string,
    body: Uint8Array<ArrayBuffer>,
  ): Promise<AuthenticatedCaller | null> {
    const match = authorizationHeader.exec(authorization);
    if (!match) return null;
    const [, kid = "", time = "", nonce = "", signature = ""] = match;
    const caller = this.config.callers.get(kid);
    const valid = await crypto.subtle.verify(
      "HMAC",
      await importCallerKey(caller?.key ?? this.#nobodysKey, "verify"),
      fromBase64Url(signature),
      await signedBytes({
        environment: this.config.environment,
        kid,
        time,
        nonce,
        body,
      }),
    );
    return caller && valid
      ? { side: caller.side, kid, time: Number(time), nonce }
      : null;
  }
}
