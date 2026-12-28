import { describe, expect, it } from "vitest";
import {
  createFixedOriginFetch,
  OriginEscapeError,
  RedirectRefusedError,
} from "../../src/core/index.js";

const origin = "https://provider.example.com";

function createFetch(response: Response) {
  const requests: Request[] = [];
  const fetch = createFixedOriginFetch(origin, async (request) => {
    requests.push(request);
    return response;
  });
  return { fetch, requests };
}

describe("createFixedOriginFetch", () => {
  it("sends to the origin and doesn't follow redirects", async () => {
    const { fetch, requests } = createFetch(new Response("ok"));
    const response = await fetch("/send", { method: "POST", redirect: "follow" });
    expect(await response.text()).toBe("ok");
    expect(requests[0]?.url).toBe(`${origin}/send`);
    expect(requests[0]?.redirect).toBe("manual");
  });

  it.each([301, 302, 303, 307, 308])("refuses a %i", async (status) => {
    const { fetch } = createFetch(
      new Response(null, {
        status,
        headers: { Location: "https://other.example.com/" },
      }),
    );
    await expect(fetch("/send")).rejects.toThrow(RedirectRefusedError);
  });

  it.each([
    "https://other.example.com/",
    "//other.example.com/",
    "/\\other.example.com/",
    "@other.example.com/",
  ])("refuses the path %s", async (path) => {
    const { fetch, requests } = createFetch(new Response("ok"));
    await expect(fetch(path)).rejects.toThrow(OriginEscapeError);
    expect(requests).toEqual([]);
  });
});
