import { describe, expect, it } from "vitest";
import {
  FakeApnsProvider,
  FakeFcmProvider,
  ManualClock,
  MemoryRateLimiter,
  MemoryStore,
} from "../../src/adapters/memory/index.js";
import { unconfiguredSecretBox } from "../../src/adapters/unconfigured.js";
import { createRelayHandler, relayPaths } from "../../src/core/index.js";

const origin = "https://relay.example.com";

function createHandler(relayOrigin = origin) {
  const clock = new ManualClock();
  return createRelayHandler({
    origin: relayOrigin,
    store: new MemoryStore(),
    fcm: new FakeFcmProvider(),
    apns: new FakeApnsProvider(),
    clock,
    rateLimiter: new MemoryRateLimiter(clock),
    secretBox: unconfiguredSecretBox,
    events: { report: () => {} },
  });
}

const handle = createHandler();
const send = (method: string, path: string, at = origin) =>
  handle(new Request(at + path, { method }));

async function expectProblem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  expect(await response.json()).toMatchObject({ status, code });
}

describe("GET /healthz", () => {
  it.each([origin, "http://10.0.0.1:8080"])("answers on %s", async (at) => {
    const response = await send("GET", "/healthz", at);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("refuses other methods", async () => {
    const response = await send("POST", "/healthz");
    expect(response.headers.get("Allow")).toBe("GET");
    await expectProblem(response, 405, "method_not_allowed");
  });
});

describe("API routes", () => {
  it("are the ones of relay.proto", () => {
    expect([...relayPaths].sort()).toEqual([
      "/v1/device/revoke",
      "/v1/enrollments",
      "/v1/enrollments/complete",
      "/v1/registrations",
      "/v1/registrations/revoke",
      "/v1/token-rotations",
      "/v1/token-rotations/complete",
      "/v1/wake",
    ]);
  });

  it.each(relayPaths)("POST %s isn't implemented yet", async (path) => {
    await expectProblem(await send("POST", path), 501, "not_implemented");
  });

  it.each(relayPaths)("%s refuses other methods", async (path) => {
    for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
      const response = await send(method, path);
      expect(response.headers.get("Allow")).toBe("POST");
      await expectProblem(response, 405, "method_not_allowed");
    }
  });

  it.each(["/", "/v1", "/v1/wake/", "/V1/wake", "/v1/unknown"])(
    "%s isn't found",
    async (path) => {
      await expectProblem(await send("POST", path), 404, "not_found");
    },
  );

  it.each([
    "http://relay.example.com",
    "https://relay.example.com:8443",
    "https://other.example.com",
  ])("are refused on %s, without a redirect", async (at) => {
    const response = await send("POST", "/v1/wake", at);
    expect(response.headers.get("Location")).toBeNull();
    await expectProblem(response, 421, "misdirected_request");
  });
});

describe("the configured origin", () => {
  it.each([
    "",
    "relay.example.com",
    "http://relay.example.com",
    "https://relay.example.com/",
    "https://relay.example.com/base",
    "https://user@relay.example.com",
  ])("can't be %j", (bad) => {
    expect(() => createHandler(bad)).toThrow(/origin/);
  });

  it("can be http on loopback", () => {
    expect(() => createHandler("http://localhost:8787")).not.toThrow();
  });
});
