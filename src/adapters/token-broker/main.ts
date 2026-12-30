import { ConfigurationError } from "../../core/index.js";
import { systemClock } from "../system-clock.js";
import { readBrokerConfig } from "./config.js";
import type { BrokerEvent } from "./events.js";
import { startTokenBrokerServer } from "./server.js";

const print = (value: object) => console.log(JSON.stringify(value));

function report(event: BrokerEvent): void {
  if (event.type === "internal_error") console.error(JSON.stringify(event));
  else print(event);
}

/** Only messages that are known to have no secret. */
function fail(error: unknown): never {
  const { name, code } = error as { name?: string; code?: string };
  console.error(
    `token-broker: ${error instanceof ConfigurationError ? error.message : [name, code].filter(Boolean).join(" ")}`,
  );
  process.exit(1);
}

async function serve(): Promise<void> {
  const server = await startTokenBrokerServer(readBrokerConfig(process.env), {
    clock: systemClock,
    fetch: (request) => fetch(request),
    report,
  });
  const stop = (signal: string) => {
    print({ type: "stopping", signal });
    void server.stop().then((drained) => {
      print({ type: "stopped", drained });
      process.exit(drained ? 0 : 1);
    }, fail);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  print({ type: "listening", port: server.port });
}

await serve().catch(fail);
