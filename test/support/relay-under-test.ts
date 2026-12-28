import {
  FakeApnsProvider,
  MemoryRateLimiter,
  MemoryStore,
} from "../../src/adapters/memory/index.js";
import { FcmSender } from "../../src/adapters/fcm/fcm-sender.js";
import { createServiceAccountSigner } from "../../src/adapters/fcm/signer.js";
import { AesGcmSecretBox } from "../../src/adapters/webcrypto/aes-gcm-secret-box.js";
import {
  authorizeWake,
  createRelayHandler,
  RelayError,
  type RateLimiterPort,
  type Shard,
  type StorePort,
} from "../../src/core/index.js";
import { errorResponse } from "../../src/core/http/responses.js";
import {
  androidPackage,
  createServiceAccount,
  FakeGoogle,
  fcmAnswer,
} from "./fake-google.js";
import { keyring as keyringOf } from "./keyrings.js";
import type { Answer, Call, TestRelay } from "./test-relay.js";

export interface Settings
  extends Pick<Call, "push" | "quotas" | "address" | "keyring"> {
  readonly now: number;
  /** Only for `authorizeWake`. */
  readonly authorize?: { readonly shard: Shard; readonly url: string };
}

/**
 * The relay with its real FCM sender, whose requests go to a fake Google. Runs
 * on Node.js and in workerd, so it uses only
 * what both have.
 */
export async function handleTestRequest(
  request: Request,
  origin: string,
  settings: Settings,
  ports: { readonly store: StorePort; readonly rateLimiter: RateLimiterPort },
) {
  const { now, authorize, push } = settings;
  if (authorize) {
    const [scheme, token] =
      request.headers.get("Authorization")?.split(" ") ?? [];
    const response = await authorizeWake(
      ports.store,
      {
        wakeToken: scheme === "DPoP" && token ? token : null,
        proof: request.headers.get("DPoP"),
        url: authorize.url,
        now,
      },
      () => authorize.shard,
    ).then(
      () => new Response(null, { status: 202 }),
      (error: unknown) => {
        if (error instanceof RelayError) return errorResponse(error);
        throw error;
      },
    );
    return { response, sent: [] };
  }
  const { publicKey, serviceAccount } = await createServiceAccount();
  const google = new FakeGoogle(publicKey);
  const fcm = new FcmSender({
    signer: createServiceAccountSigner(serviceAccount),
    androidPackage,
    clock: { now: () => now },
    fetch: google.fetch,
  });
  const apns = new FakeApnsProvider();
  if (push) {
    google.sendAnswers.push(() => fcmAnswer(push));
    apns.nextResult = push;
  }
  const handle = createRelayHandler({
    origin,
    ...ports,
    fcm,
    apns,
    clock: { now: () => now },
    secretBox: await AesGcmSecretBox.create(
      settings.keyring ?? keyringOf("k1"),
    ),
    events: { report: () => {} },
    clientAddress: () => settings.address ?? null,
    permission: null,
    ...(settings.quotas ? { quotas: settings.quotas } : {}),
  });
  const response = await handle(request);
  return { response, sent: [...google.sent, ...apns.sent] };
}

export type Transport = (
  request: { url: string; init: RequestInit },
  settings: Settings,
) => Promise<{ response: Response; sent: Answer["sent"] }>;

export function createTestRelay(
  origin: string,
  store: StorePort,
  transport: Transport,
): TestRelay {
  const send = async (
    path: string,
    init: RequestInit,
    settings: Settings,
  ): Promise<Answer> => {
    const { response, sent } = await transport(
      { url: origin + path, init: { method: "POST", ...init } },
      settings,
    );
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text === "" ? undefined : JSON.parse(text),
      sent,
    };
  };
  return {
    origin,
    store,
    call: ({ path, headers = {}, body, now = Date.now(), ...settings }) =>
      send(
        path,
        {
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body ?? {}),
        },
        { ...settings, now },
      ),
    authorize: ({ headers, shard, url, now }) =>
      send("/v1/wake", { headers }, { now, authorize: { shard, url } }),
  };
}

export function createMemoryRelay(): TestRelay {
  const origin = "https://relay.example.com";
  const store = new MemoryStore();
  let now = 0;
  const rateLimiter = new MemoryRateLimiter({ now: () => now });
  return createTestRelay(origin, store, ({ url, init }, settings) => {
    now = settings.now;
    return handleTestRequest(new Request(url, init), origin, settings, {
      store,
      rateLimiter,
    });
  });
}
