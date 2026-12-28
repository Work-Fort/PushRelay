import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRequestListener,
  type BridgeOptions,
} from "../../src/adapters/node/http-bridge.js";
import { startPeriodicTask } from "../../src/adapters/node/periodic.js";
import { createReadiness } from "../../src/adapters/node/readiness.js";
import type { RelayEvent } from "../../src/core/index.js";
import { send } from "../support/node-process.js";

const host = { Host: "relay.example.com" };
const events: RelayEvent[] = [];
const report = { report: (event: RelayEvent) => void events.push(event) };
let server: Server | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  events.length = 0;
});

async function serve(
  handle: BridgeOptions["handle"],
  isClosing = () => false,
): Promise<number> {
  server = createServer(
    createRequestListener({
      protocol: "https:",
      handle,
      isClosing,
      events: report,
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

/** Sends exactly this text, and returns all that comes until the end. */
async function exchange(port: number, text: string): Promise<string> {
  const socket = connect(port, "127.0.0.1");
  socket.write(text);
  let answer = "";
  for await (const chunk of socket.setEncoding("utf8")) answer += chunk;
  return answer;
}

describe("the bridge from node:http", () => {
  it("passes on the request and the answer", async () => {
    const port = await serve(async (request, address) =>
      Response.json(
        {
          url: request.url,
          method: request.method,
          test: request.headers.get("X-Test"),
          body: await request.text(),
          address,
        },
        { status: 201, headers: { "X-Answer": "yes" } },
      ),
    );
    const response = await send(port, "/a?b=c", {
      method: "POST",
      headers: { ...host, "X-Test": "1", "X-Forwarded-Proto": "http" },
      body: "text",
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("X-Answer")).toBe("yes");
    expect(await response.json()).toEqual({
      url: "https://relay.example.com/a?b=c",
      method: "POST",
      test: "1",
      body: "text",
      address: "127.0.0.1",
    });
  });

  it("joins repeated credentials, so that none is chosen silently", async () => {
    const port = await serve(
      async (request) => new Response(request.headers.get("Authorization")),
    );
    const answer = await exchange(
      port,
      "GET / HTTP/1.1\r\nHost: relay.example.com\r\nAuthorization: a\r\n" +
        "Authorization: b\r\nConnection: close\r\n\r\n",
    );
    expect(answer).toMatch(/\r\n\r\na, b$/);
  });

  it.each([
    ["GET //other.example.com/v1/wake", "relay.example.com", 200],
    ["GET http://other.example.com/", "relay.example.com", 400],
    ["OPTIONS *", "relay.example.com", 400],
    ["GET /", "user@relay.example.com", 400],
    ["GET /", "relay.example.com/x?", 400],
    ["TRACE /", "relay.example.com", 400],
  ])("never lets %s with Host %s choose the origin", async (line, name, status) => {
    const port = await serve(async (request) => new Response(request.url));
    const answer = await exchange(
      port,
      `${line} HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`,
    );
    expect(answer).toMatch(new RegExp(`^HTTP/1.1 ${status} `));
    if (status === 200) expect(answer).toContain("https://relay.example.com//other");
    expect(events).toEqual([]);
  });

  it("answers a body that is too large, and ends the connection", async () => {
    const port = await serve(async (request) => {
      const reader = request.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      return new Response(null, { status: 400 });
    });
    const answer = await exchange(
      port,
      "POST / HTTP/1.1\r\nHost: relay.example.com\r\nContent-Length: 1000000\r\n\r\n" +
        "x".repeat(20_000),
    );
    expect(answer).toMatch(/^HTTP\/1.1 400 /);
    expect(answer).toMatch(/connection: close/i);
  });

  it("doesn't take an interrupted body for a whole one", async () => {
    let read: Promise<string> | undefined;
    const port = await serve(async (request) => {
      read = request.text();
      return new Response(await read);
    });
    const socket = connect(port, "127.0.0.1");
    socket.write(
      "POST / HTTP/1.1\r\nHost: relay.example.com\r\nContent-Length: 9\r\n\r\n{}",
    );
    await expect.poll(() => read !== undefined).toBe(true);
    socket.destroy();
    await expect(read).rejects.toThrow("Malformed request");
    expect(events).toEqual([]);
  });

  it("hides what an unexpected error says", async () => {
    const port = await serve(() => Promise.reject(new TypeError("secret")));
    const response = await send(port, "/", { headers: host });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("secret");
    expect(events).toEqual([
      { type: "internal_error", route: "", errorName: "TypeError" },
    ]);
  });

  it("ends connections while the server closes", async () => {
    const port = await serve(
      async () => new Response("last"),
      () => true,
    );
    const answer = await exchange(
      port,
      "GET / HTTP/1.1\r\nHost: relay.example.com\r\n\r\n",
    );
    expect(answer).toMatch(/connection: close/i);
  });
});

describe("readiness", () => {
  it("asks once for many, and is false after a failure", async () => {
    let calls = 0;
    const isReady = createReadiness(async () => {
      calls += 1;
      throw new Error("no database");
    });
    expect(await Promise.all([isReady(), isReady()])).toEqual([false, false]);
    expect(await isReady()).toBe(false);
    expect(calls).toBe(1);
  });

  it("doesn't wait for a check that hangs", async () => {
    const isReady = createReadiness(() => new Promise(() => {}));
    expect(await isReady()).toBe(false);
  });
});

describe("a periodic task", () => {
  it("goes on after a failure, never overlaps, and stops after its run", async () => {
    let running = 0;
    let runs = 0;
    const task = startPeriodicTask(
      async () => {
        expect(++running).toBe(1);
        runs += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        if (runs === 1) throw new TypeError("secret");
      },
      1,
      report,
    );
    await expect.poll(() => runs).toBeGreaterThan(2);
    await task.stop();
    expect(running).toBe(0);
    const { length } = events;
    expect(events[0]).toEqual({
      type: "internal_error",
      route: "scheduled",
      errorName: "TypeError",
    });
    expect(length).toBe(1);
    const after = runs;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runs).toBe(after);
  });
});
