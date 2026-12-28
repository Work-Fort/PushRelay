import { DurableObject } from "cloudflare:workers";
import { consoleEvents } from "../console-events.js";
import { readFcmBrokerConfig, type FcmSettings } from "../fcm/config.js";
import { TokenBroker } from "../fcm/token-broker.js";
import { TokenCoordinator } from "../fcm/token-coordinator.js";
import type { TokenResult, TokenSource } from "../fcm/token-source.js";
import { systemClock } from "../system-clock.js";

/**
 * The one TokenCoordinator of a deployment. It never uses its storage, so that no
 * token or permission can be in it, in a backup or in a snapshot. If the object
 * is evicted, it starts with nothing and asks the broker again.
 */
export class TokenCoordinatorObject extends DurableObject<FcmSettings> {
  #coordinator: TokenCoordinator | undefined;

  get(request: Parameters<TokenSource["get"]>[0]): Promise<TokenResult> {
    this.#coordinator ??= new TokenCoordinator(
      new TokenBroker(
        readFcmBrokerConfig(this.env).broker,
        systemClock,
        (outgoing) => fetch(outgoing),
      ),
      systemClock,
      consoleEvents,
    );
    return this.#coordinator.get(request);
  }
}

/** Reaches the one TokenCoordinatorObject from any isolate of the Worker. */
export class DurableObjectTokenSource implements TokenSource {
  constructor(
    private readonly namespace: DurableObjectNamespace<TokenCoordinatorObject>,
  ) {}

  async get(request: Parameters<TokenSource["get"]>[0]): Promise<TokenResult> {
    // A new stub each time: one that has thrown may stay broken.
    const id = this.namespace.idFromName("token-coordinator");
    return this.namespace.get(id).get(request);
  }
}
