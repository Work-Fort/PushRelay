import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, URL } from "node:url";
import {
  androidPackage,
  createServiceAccount,
  FakeGoogle,
} from "./fake-google.js";
import {
  brokerOrigin,
  brokerSettings,
  type FakeTokenBroker,
} from "./fake-token-broker.js";

const pathOf = (path: string) =>
  fileURLToPath(new URL(`../../${path}`, import.meta.url));

type Environment = Readonly<Record<string, string>>;

/** Runs a built entrypoint, by default that of the relay's container, with only this environment. */
export function runMain(
  args: readonly string[],
  env: Environment,
  entrypoint = "adapters/node/main.js",
) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      pathOf("test/support/fake-google-preload.mjs"),
      pathOf(`dist-node/${entrypoint}`),
      ...args,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
  const exited = once(child, "close").then(([code]) => code as number | null);
  return {
    child,
    exited,
    stdout: () => stdout,
    stderr: () => stderr,
    /** The whole lines of stdout, each of which has to be JSON. */
    events: (): any[] =>
      stdout
        .split("\n")
        .slice(0, -1)
        .map((line) => JSON.parse(line)),
  };
}

export type MainProcess = ReturnType<typeof runMain>;

/** Waits for an event on stdout. Fails if the process ends without it. */
export async function eventOf(
  main: MainProcess,
  matches: (event: any) => boolean,
): Promise<any> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const event = main.events().find(matches);
    if (event) return event;
    if (main.child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no such event: ${main.stdout()}${main.stderr()}`);
}

/**
 * The fake Google as a server, for processes with fake-google-preload.mjs. With
 * a token broker, that is what the settings in `env` use.
 */
export async function startFakeGoogle(broker?: FakeTokenBroker) {
  const { publicKey, serviceAccount } = await createServiceAccount();
  const google = new FakeGoogle(publicKey);
  if (broker) google.accepts = (token) => broker.accepts(token);
  /** Waits here before it answers a push. */
  const gate = { open: Promise.resolve() };
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const url = String(incoming.headers["x-url"]);
    const target =
      broker && new URL(url).origin === brokerOrigin ? broker : google;
    const answer = await target.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          Authorization: incoming.headers.authorization ?? "",
          "Content-Type": incoming.headers["content-type"] ?? "",
        },
        body: Buffer.concat(chunks).toString(),
      }),
    );
    if (target === google) await gate.open;
    outgoing.statusCode = answer.status;
    outgoing.end(await answer.text());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    google,
    gate,
    env: {
      FAKE_GOOGLE_URL: `http://127.0.0.1:${port}/`,
      ...(broker
        ? brokerSettings("w1")
        : {
            FCM_SERVICE_ACCOUNT: serviceAccount,
            FCM_ANDROID_PACKAGE: androidPackage,
          }),
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Like fetch, but with any Host, as a proxy would pass it on. */
export async function send(
  port: number,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  const outgoing = httpRequest({
    host: "127.0.0.1",
    port,
    path,
    method: init.method ?? "GET",
    headers: init.headers ?? {},
    agent: false,
  });
  outgoing.end(init.body);
  const [incoming] = await once(outgoing, "response");
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    headers.set(name, String(value));
  }
  const body = Buffer.concat(chunks).toString();
  return new Response(body === "" ? null : body, {
    status: incoming.statusCode,
    headers,
  });
}
