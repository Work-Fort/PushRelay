import {
  create,
  type DescMessage,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { toWireJsonString } from "@workfort/proto";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  TokenErrorCode,
  TokenErrorSchema,
  TokenResponseSchema,
} from "../../gen/workfort/pushrelay/token/v1/token_pb.js";
import { tokenPath } from "../fcm/token-protocol.js";
import { within } from "../node/within.js";
import type { BrokerConfig } from "./config.js";
import type { Refusal } from "./events.js";
import {
  TokenService,
  type TokenOutcome,
  type TokenServiceDeps,
} from "./service.js";

const maxBodyBytes = 1024;

const commonHeaders = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
};

const refusals: Record<Refusal, readonly [status: number, TokenErrorCode]> = {
  not_authenticated: [401, TokenErrorCode.NOT_AUTHENTICATED],
  too_old: [401, TokenErrorCode.TOO_OLD],
  already_used: [409, TokenErrorCode.ALREADY_USED],
  not_active: [403, TokenErrorCode.NOT_ACTIVE],
  slow_down: [429, TokenErrorCode.SLOW_DOWN],
  unavailable: [503, TokenErrorCode.UNAVAILABLE],
};

interface Answer {
  readonly status: number;
  readonly json: string;
  readonly retryAfterSeconds?: number | undefined;
}

export interface TokenBrokerServer {
  readonly port: number;
  /**
   * Takes no more requests and lets those in progress finish. False if the grace
   * period was too short. Then the process has to end, which is safe.
   */
  stop(): Promise<boolean>;
}

/** The token service of token.proto, with Google behind it. */
export async function startTokenBrokerServer(
  config: BrokerConfig,
  deps: TokenServiceDeps,
): Promise<TokenBrokerServer> {
  const service = new TokenService(config, deps);
  let closing = false;
  const listener: RequestListener = (incoming, outgoing) => {
    void respond(service, incoming)
      .catch((error: unknown) => {
        deps.report({
          type: "internal_error",
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return toAnswer({ kind: "refused", code: "unavailable" });
      })
      .then((answer) => send(answer, incoming, outgoing, closing))
      .catch(() => outgoing.destroy());
  };
  const server = createServer(
    {
      headersTimeout: 10_000,
      requestTimeout: 10_000,
      // Longer than the idle timeout of usual load balancers.
      keepAliveTimeout: 75_000,
      // Answered here instead of by Node.js, like any other bad request.
      requireHostHeader: false,
    },
    listener,
  );
  server.on("checkExpectation", listener);
  server.on("clientError", (_error, socket) => {
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    socket.end(
      "HTTP/1.1 400 Bad Request\r\nCache-Control: no-store\r\n" +
        "X-Content-Type-Options: nosniff\r\nContent-Length: 0\r\n" +
        "Connection: close\r\n\r\n",
    );
  });
  server.listen(config.port, config.host);
  await once(server, "listening");

  const drain = async () => {
    const closed = once(server, "close");
    server.close();
    await closed;
    return true;
  };
  let stopping: Promise<boolean> | undefined;
  return {
    port: (server.address() as AddressInfo).port,
    stop: () => {
      closing = true;
      return (stopping ??= within(config.shutdownGraceMillis, drain(), false));
    },
  };
}

/**
 * Compares the target as it was sent. A parsed URL would hide "/v1/../v1/token"
 * or an empty query.
 */
async function respond(
  service: TokenService,
  incoming: IncomingMessage,
): Promise<Answer> {
  const { method, url: target } = incoming;
  if (method === "GET" && target === "/healthz") {
    return { status: 200, json: '{"status":"ok"}' };
  }
  const authorization = onlyHeader(incoming, "authorization");
  if (method !== "POST" || target !== tokenPath || authorization === null) {
    return toAnswer(service.refuseUnknown());
  }
  const body = await readBody(incoming);
  return toAnswer(
    body === null
      ? service.refuseUnknown()
      : await service.request(authorization, body),
  );
}

/** Null if it is missing or repeated, of which Node.js would hide the latter. */
function onlyHeader(
  { rawHeaders }: IncomingMessage,
  name: string,
): string | null {
  const values = rawHeaders.filter(
    (_, i) => i % 2 === 1 && rawHeaders[i - 1]?.toLowerCase() === name,
  );
  return values.length === 1 ? (values[0] ?? null) : null;
}

/** Null if it is too long, or the caller went away. */
async function readBody(
  incoming: IncomingMessage,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    // Leaves the connection open for the answer.
    for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).byteLength;
      if (size > maxBodyBytes) return null;
      chunks.push(chunk as Buffer);
    }
  } catch {
    return null;
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function toAnswer(outcome: TokenOutcome): Answer {
  if (outcome.kind === "granted") {
    const { accessToken, expiresAt, turn } = outcome.token;
    const end = timestampFromMs(expiresAt);
    return {
      status: 200,
      json: encode(TokenResponseSchema, {
        accessToken,
        expiresAt: end,
        turn,
        permissionExpiresAt: end,
      }),
    };
  }
  const [status, code] = refusals[outcome.code];
  const { retryAfterSeconds } = outcome;
  return {
    status,
    json: encode(TokenErrorSchema, {
      code,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    }),
    retryAfterSeconds,
  };
}

const encode = <Desc extends DescMessage>(
  schema: Desc,
  message: MessageInitShape<Desc>,
): string => toWireJsonString(schema, create(schema, message));

function send(
  { status, json, retryAfterSeconds }: Answer,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  closing: boolean,
): void {
  outgoing.writeHead(status, {
    ...commonHeaders,
    "Content-Length": Buffer.byteLength(json),
    ...(retryAfterSeconds === undefined
      ? {}
      : { "Retry-After": String(retryAfterSeconds) }),
    // What is left of an unread body must not be taken for the next request.
    ...(closing || !incoming.complete ? { Connection: "close" } : {}),
  });
  outgoing.end(json);
}
