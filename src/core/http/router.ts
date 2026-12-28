import { RelayError } from "../domain/errors.js";
import type { EventPort } from "../ports/index.js";
import { parseOrigin } from "./origin.js";
import { errorResponse } from "./responses.js";

export type RelayHandler = (request: Request) => Promise<Response>;

export interface Route {
  readonly method: "GET" | "POST";
  /** Matched exactly. */
  readonly path: string;
  /** Also answers on other origins. Only for routes without credentials. */
  readonly anyOrigin?: boolean;
  readonly handle: RelayHandler;
}

export interface RouterOptions {
  /** The relay's one public origin. */
  readonly origin: string;
  readonly events: EventPort;
}

export function createRouter(
  routes: readonly Route[],
  options: RouterOptions,
): RelayHandler {
  const origin = parseOrigin(options.origin);
  const routesByPath = new Map(routes.map((route) => [route.path, route]));

  return async (request) => {
    const url = new URL(request.url);
    const route = routesByPath.get(url.pathname);
    try {
      // Refused rather than redirected: a redirect would invite the client to
      // send its credentials again.
      if (url.origin !== origin && !route?.anyOrigin) {
        throw new RelayError("misdirected_request");
      }
      if (!route) throw new RelayError("not_found");
      if (request.method !== route.method) {
        throw new RelayError("method_not_allowed", { Allow: route.method });
      }
      return await route.handle(request);
    } catch (error) {
      if (error instanceof RelayError) return errorResponse(error);
      options.events.report({
        type: "internal_error",
        route: route?.path ?? "",
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return errorResponse(new RelayError("internal"));
    }
  };
}
