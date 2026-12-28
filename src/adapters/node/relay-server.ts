import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  advanceKeyRotation,
  createRelayHandler,
  type EventPort,
  type RelayDeps,
} from "../../core/index.js";
import { jsonResponse } from "../../core/http/responses.js";
import {
  createPool,
  isSchemaReady,
  migrate,
  PostgresRateLimiter,
  PostgresStore,
} from "../postgres/index.js";
import { systemClock } from "../system-clock.js";
import { unconfiguredApns } from "../unconfigured.js";
import { AesGcmSecretBox } from "../webcrypto/aes-gcm-secret-box.js";
import { clientAddressOf } from "./client-address.js";
import type { ServerConfig } from "./config.js";
import { createRequestListener } from "./http-bridge.js";
import { startPeriodicTask } from "./periodic.js";
import { createReadiness } from "./readiness.js";

const cleanupIntervalMillis = 60 * 60 * 1000;

export interface RelayServer {
  readonly port: number;
  /**
   * Takes no more requests, lets those in progress and the current key rotation
   * finish, and closes the pool. False if the grace period was too short. Then
   * the process has to end, which is safe: every step in the store is atomic.
   */
  stop(): Promise<boolean>;
}

/**
 * The whole relay on Node.js. `fcm` is whatever may send for this deployment, and
 * `permission` what it needs to act, or null.
 */
export async function startRelayServer(
  config: Omit<ServerConfig, "fcm">,
  {
    fcm,
    permission,
    events,
  }: Pick<RelayDeps, "fcm" | "permission"> & { readonly events: EventPort },
): Promise<RelayServer> {
  const secretBox = await AesGcmSecretBox.create(config.providerTokenKeys);
  const pool = createPool({ connectionString: config.postgresUrl });
  try {
    const store = new PostgresStore(pool);
    const rateLimiter = new PostgresRateLimiter(pool);
    const addresses = new WeakMap<Request, string | null>();
    // Before the database is touched, because it also checks the origin.
    const relay = createRelayHandler({
      origin: config.origin,
      store,
      fcm,
      permission,
      apns: unconfiguredApns,
      clock: systemClock,
      rateLimiter,
      secretBox,
      events,
      clientAddress: (request) => addresses.get(request) ?? null,
    });
    await migrate(pool);

    let closing = false;
    const isReady = createReadiness(() => isSchemaReady(pool));
    const server = createServer(
      {
        headersTimeout: 10_000,
        requestTimeout: 30_000,
        // Longer than the idle timeout of usual load balancers. Otherwise they
        // may send a request into a connection that is being closed.
        keepAliveTimeout: 75_000,
      },
      createRequestListener({
        protocol: new URL(config.origin).protocol,
        isClosing: () => closing,
        events,
        handle: async (request, connectionAddress) => {
          if (
            request.method === "GET" &&
            new URL(request.url).pathname === "/readyz"
          ) {
            return !closing && (await isReady())
              ? jsonResponse(200, '{"status":"ready"}')
              : jsonResponse(503, '{"status":"unavailable"}');
          }
          addresses.set(
            request,
            clientAddressOf(
              request.headers,
              connectionAddress,
              config.clientAddress,
            ),
          );
          return relay(request);
        },
      }),
    );
    server.listen(config.port, config.host);
    await once(server, "listening");

    const tasks = [
      startPeriodicTask(
        () =>
          advanceKeyRotation({ store, secretBox, clock: systemClock, events }),
        config.keyRotationIntervalMillis,
        events,
      ),
      startPeriodicTask(
        async () => {
          await store.sweep(systemClock.now());
          await rateLimiter.sweep();
        },
        cleanupIntervalMillis,
        events,
      ),
    ];

    const drain = async () => {
      const closed = once(server, "close");
      server.close();
      await Promise.all([closed, ...tasks.map((task) => task.stop())]);
      await pool.end();
      return true;
    };
    let stopping: Promise<boolean> | undefined;
    return {
      port: (server.address() as AddressInfo).port,
      stop: () => {
        closing = true;
        return (stopping ??= within(config.shutdownGraceMillis, drain()));
      },
    };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

async function within(
  millis: number,
  work: Promise<boolean>,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, millis, false);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
