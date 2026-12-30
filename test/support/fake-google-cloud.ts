import { brokerEnvironment } from "./fake-token-broker.js";

export const senderServiceAccount =
  "fcm-sender@example-project.iam.gserviceaccount.com";

/** 48 equal characters' worth of bytes each, as in fake-token-broker.ts. */
export const callerKeysOf = (sides: Record<string, Record<string, string>>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(sides).map(([side, keys]) => [
        side,
        Object.fromEntries(
          Object.entries(keys).map(([kid, four]) => [kid, four.repeat(16)]),
        ),
      ]),
    ),
  );

export const brokerServerSettings = {
  TOKEN_BROKER_ENVIRONMENT: brokerEnvironment,
  TOKEN_BROKER_CALLER_KEYS: callerKeysOf({
    worker: { w1: "AQEB" },
    container: { h1: "AwMD" },
  }),
  TOKEN_BROKER_FCM_SENDER_SA: senderServiceAccount,
  TOKEN_BROKER_NONCE_BUCKET: "example-nonces",
  TOKEN_BROKER_STATE_BUCKET: "example-state",
};

export type Part = "metadata" | "nonces" | "active_side" | "iam";

const json = (value: unknown, headers: Record<string, string> = {}) =>
  Response.json(value, { headers });

/**
 * What the token broker uses of Google Cloud: the metadata server, Cloud Storage
 * and IAM Service Account Credentials. Refuses every request that isn't exactly
 * as expected, and remembers why in `unexpected`.
 */
export class FakeGoogleCloud {
  /** The content of active-side.json. */
  state: unknown = {
    active: "worker",
    turn: 1,
    earliest_activation_at: "2020-01-01T00:00:00Z",
  };
  /** Names of the objects in the nonce bucket. */
  readonly objects = new Set<string>();
  readonly calls: Part[] = [];
  readonly minted: string[] = [];
  readonly unexpected: string[] = [];
  /** Answers for a part instead of the usual ones, while set. */
  readonly instead: Partial<Record<Part, () => Response | Promise<Response>>> = {};
  /** Called before each usual answer. */
  before: (part: Part) => void | Promise<void> = () => {};
  tokenSeconds = 3600;
  ownTokenSeconds = 3600;
  #ownTokens = 0;

  constructor(private readonly now: () => number = Date.now) {}

  count(part: Part): number {
    return this.calls.filter((call) => call === part).length;
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const found = await this.#route(request);
    if (!found) {
      this.unexpected.push(`${request.method} ${request.url}`);
      return new Response("unexpected", { status: 400 });
    }
    const [part, answer] = found;
    this.calls.push(part);
    const instead = this.instead[part];
    if (instead) return instead();
    await this.before(part);
    return answer();
  };

  async #route(request: Request): Promise<[Part, () => Response] | null> {
    const { method, url, headers } = request;
    if (request.redirect !== "manual") return null;
    const body = await request.text();
    if (
      url ===
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"
    ) {
      if (
        method !== "GET" ||
        headers.get("Metadata-Flavor") !== "Google" ||
        headers.get("Authorization")
      ) {
        return null;
      }
      return [
        "metadata",
        () =>
          json(
            {
              access_token: `own-token-${++this.#ownTokens}`,
              expires_in: this.ownTokenSeconds,
              token_type: "Bearer",
            },
            { "Metadata-Flavor": "Google" },
          ),
      ];
    }
    if (headers.get("Authorization") !== `Bearer own-token-${this.#ownTokens}`) {
      return null;
    }
    const upload =
      /^https:\/\/storage\.googleapis\.com\/upload\/storage\/v1\/b\/example-nonces\/o\?uploadType=media&name=(nonces\/[\w-]{32}|forced-refresh\/\d+)&ifGenerationMatch=0$/.exec(
        url,
      );
    if (upload && method === "POST" && body === "") {
      return [
        "nonces",
        () => {
          const name = upload[1] as string;
          if (this.objects.has(name)) return new Response("", { status: 412 });
          this.objects.add(name);
          return json({ name });
        },
      ];
    }
    if (
      url ===
        "https://storage.googleapis.com/storage/v1/b/example-state/o/active-side.json?alt=media" &&
      method === "GET" &&
      headers.get("Cache-Control") === "no-store"
    ) {
      return ["active_side", () => json(this.state)];
    }
    if (
      url ===
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${senderServiceAccount}:generateAccessToken` &&
      method === "POST" &&
      headers.get("Content-Type") === "application/json" &&
      body ===
        '{"scope":["https://www.googleapis.com/auth/firebase.messaging"],"lifetime":"3600s"}'
    ) {
      return [
        "iam",
        () => {
          const accessToken = `sender-token-${this.minted.length + 1}`;
          this.minted.push(accessToken);
          const end = new Date(this.now() + this.tokenSeconds * 1000);
          return json({
            accessToken,
            expireTime: end.toISOString().replace(".000Z", "Z"),
          });
        },
      ];
    }
    return null;
  }
}
