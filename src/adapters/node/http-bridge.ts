import type {
  IncomingMessage,
  RequestListener,
  ServerResponse,
} from "node:http";
import { RelayError, type EventPort, type RelayHandler } from "../../core/index.js";
import { errorResponse } from "../../core/http/responses.js";

export interface BridgeOptions {
  /** "https:" or "http:", that of the relay's public origin. */
  readonly protocol: string;
  readonly handle: (
    request: Request,
    connectionAddress: string | undefined,
  ) => ReturnType<RelayHandler>;
  /** Whether connections should end after their current response. */
  readonly isClosing: () => boolean;
  readonly events: EventPort;
}

/** Serves a handler of standard Requests with `node:http`. */
export function createRequestListener({
  protocol,
  handle,
  isClosing,
  events,
}: BridgeOptions): RequestListener {
  const respond = async (incoming: IncomingMessage): Promise<Response> => {
    try {
      const request = toRequest(incoming, protocol);
      return await handle(request, incoming.socket.remoteAddress);
    } catch (error) {
      if (error instanceof RelayError) return errorResponse(error);
      events.report({
        type: "internal_error",
        route: "",
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return errorResponse(new RelayError("internal"));
    }
  };
  return (incoming, outgoing) => {
    void respond(incoming)
      .then((response) => send(response, incoming, outgoing, isClosing()))
      .catch(() => outgoing.destroy());
  };
}

/**
 * The URL has the Host that the client asked for, so that the core refuses other
 * origins. TLS ends at a proxy, so the scheme can only be the configured one.
 */
function toRequest(incoming: IncomingMessage, protocol: string): Request {
  const { method = "", url: target = "", rawHeaders } = incoming;
  const host = incoming.headers.host ?? "";
  // Joined as text: as a relative URL, "//other.example.com/" would be a host.
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host) || !target.startsWith("/")) {
    throw new RelayError("invalid_request");
  }
  try {
    const headers = new Headers();
    // The raw ones, because Node.js silently drops some repeated headers.
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      headers.append(rawHeaders[i] ?? "", rawHeaders[i + 1] ?? "");
    }
    const hasBody = method !== "GET" && method !== "HEAD";
    return new Request(`${protocol}//${host}${target}`, {
      method,
      headers,
      ...(hasBody ? { body: bodyOf(incoming), duplex: "half" as const } : {}),
    });
  } catch {
    // A method, URL or header that a Request can't have.
    throw new RelayError("invalid_request");
  }
}

/** Unlike `Readable.toWeb`, leaves the connection open for the answer. */
function bodyOf(incoming: IncomingMessage): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Uint8Array> = incoming.iterator({
    destroyOnReturn: false,
  });
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await chunks.next();
          if (done) controller.close();
          else controller.enqueue(new Uint8Array(value));
        } catch {
          // The client went away in the middle of its body.
          controller.error(new RelayError("invalid_request"));
        }
      },
      async cancel() {
        await chunks.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}

async function send(
  response: Response,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  closing: boolean,
): Promise<void> {
  const body = Buffer.from(await response.arrayBuffer());
  outgoing.statusCode = response.status;
  for (const [name, value] of response.headers) outgoing.setHeader(name, value);
  // What is left of an unread body must not be taken for the next request.
  if (closing || !incoming.complete) outgoing.setHeader("Connection", "close");
  outgoing.end(body);
}
