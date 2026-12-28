import type { PushMessage, PushResult } from "../../src/core/index.js";

export const androidPackage = "com.example.app";
const projectId = "example-project";
const clientEmail = "relay@example-project.iam.gserviceaccount.com";

interface Keys {
  readonly publicKey: CryptoKey;
  readonly serviceAccount: string;
}
let keys: Keys | undefined;

/** A service account with a new key, so that no private key is in the repo. */
export async function createServiceAccount(): Promise<Keys> {
  if (keys) return keys;
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  const base64 = btoa(String.fromCharCode(...der));
  keys = {
    publicKey: pair.publicKey,
    serviceAccount: JSON.stringify({
      type: "service_account",
      project_id: projectId,
      private_key_id: "test-key",
      private_key: `-----BEGIN PRIVATE KEY-----\n${base64.replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`,
      client_email: clientEmail,
      // Never to be used.
      token_uri: "https://other.example.com/token",
    }),
  };
  return keys;
}

export const fcmError = (status: number, errorCode: string, headers = {}) =>
  Response.json(
    {
      error: {
        code: status,
        message: "synthetic",
        details: [
          {
            "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
            errorCode,
          },
        ],
      },
    },
    { status, headers },
  );

/** How FCM says each result. */
export function fcmAnswer(result: PushResult): Response {
  switch (result.kind) {
    case "accepted":
      return Response.json({ name: `projects/${projectId}/messages/1` });
    case "unregistered":
      return fcmError(404, "UNREGISTERED");
    case "rejected":
      return fcmError(400, "INVALID_ARGUMENT");
    case "unavailable":
      return fcmError(
        503,
        "UNAVAILABLE",
        result.retryAfterSeconds === undefined
          ? {}
          : { "Retry-After": String(result.retryAfterSeconds) },
      );
    case "misconfigured":
      return Response.json({ error: { code: 403 } }, { status: 403 });
  }
}

const decode = (part = "") =>
  Uint8Array.from(
    atob(part.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );
const decodeJson = (part?: string) =>
  JSON.parse(new TextDecoder().decode(decode(part)));

/**
 * Google's token endpoint and FCM. Refuses assertions and access tokens that
 * aren't right, and records what it is asked to send. Runs on Node.js and in
 * workerd.
 */
export class FakeGoogle {
  /** What FCM got, as raw JSON and as the message that it stands for. */
  readonly raw: any[] = [];
  readonly sent: PushMessage[] = [];
  readonly assertions: { header: any; claims: any }[] = [];
  /** Answers instead of the usual ones, each used once. */
  readonly tokenAnswers: (() => Response)[] = [];
  readonly sendAnswers: (() => Response)[] = [];

  /** Which access tokens FCM takes. Usually only the last one from here. */
  accepts = (token: string): boolean =>
    token === `access-${this.assertions.length}`;

  /** Without a key, no service account can get a token. */
  constructor(private readonly publicKey: CryptoKey | null) {}

  readonly fetch = async (request: Request): Promise<Response> => {
    const { origin, pathname } = new URL(request.url);
    if (request.method === "POST") {
      if (origin + pathname === "https://oauth2.googleapis.com/token") {
        return this.#token(new URLSearchParams(await request.text()));
      }
      if (
        origin + pathname ===
        `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`
      ) {
        return this.#send(request);
      }
    }
    return new Response("unexpected request", { status: 418 });
  };

  async #token(form: URLSearchParams): Promise<Response> {
    const [header, claims, signature] = form.get("assertion")?.split(".") ?? [];
    const valid = this.publicKey && await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      this.publicKey,
      decode(signature),
      new TextEncoder().encode(`${header}.${claims}`),
    );
    if (
      !valid ||
      form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer"
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    this.assertions.push({
      header: decodeJson(header),
      claims: decodeJson(claims),
    });
    return (
      this.tokenAnswers.shift()?.() ??
      Response.json({
        access_token: `access-${this.assertions.length}`,
        expires_in: 3600,
        token_type: "Bearer",
      })
    );
  }

  async #send(request: Request): Promise<Response> {
    const [scheme, token = ""] =
      request.headers.get("Authorization")?.split(" ") ?? [];
    if (scheme !== "Bearer" || !this.accepts(token)) {
      return Response.json({ error: { code: 401 } }, { status: 401 });
    }
    const body = (await request.json()) as any;
    this.raw.push(body);
    const { token: providerToken, data, android } = body.message;
    this.sent.push({
      providerToken,
      payload: { ...data, v: Number(data.v) },
      urgency: android.priority === "HIGH" ? "high" : "normal",
    });
    return this.sendAnswers.shift()?.() ?? fcmAnswer({ kind: "accepted" });
  }
}
