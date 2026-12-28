import { describe, expect, it } from "vitest";
import { RelayError, type RelayEvent } from "../../src/core/index.js";
import { createRouter } from "../../src/core/http/router.js";

const origin = "https://relay.example.com";

async function answerTo(error: unknown) {
  const events: RelayEvent[] = [];
  const handle = createRouter(
    [
      {
        method: "POST",
        path: "/fails",
        handle: async () => {
          throw error;
        },
      },
    ],
    { origin, events: { report: (event) => events.push(event) } },
  );
  const request = new Request(`${origin}/fails?q=synthetic-secret`, {
    method: "POST",
    headers: { Authorization: "DPoP synthetic-secret" },
  });
  return { response: await handle(request), events };
}

describe("an unexpected error", () => {
  it("is a 500 that gives nothing away, in the answer or the event", async () => {
    const { response, events } = await answerTo(
      new TypeError("failed with synthetic-secret"),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).not.toContain("synthetic-secret");
    expect(events).toEqual([
      { type: "internal_error", route: "/fails", errorName: "TypeError" },
    ]);
  });
});

describe("a relay error", () => {
  it.each([
    ["invalid_dpop_proof", 'DPoP error="invalid_dpop_proof", algs="EdDSA"'],
    ["invalid_token", 'DPoP error="invalid_token", algs="EdDSA"'],
    ["invalid_device_credential", 'Bearer error="invalid_token"'],
  ] as const)("%s has its challenge", async (code, challenge) => {
    const { response, events } = await answerTo(new RelayError(code));
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(challenge);
    expect(events).toEqual([]);
  });

  it("says when to retry after a rate limit", async () => {
    const { response } = await answerTo(RelayError.rateLimited(0.2));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("1");
  });
});
