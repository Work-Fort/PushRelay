/**
 * The real Worker, whose requests to the outside go to the test instead. Never
 * deployed.
 */
import { env } from "cloudflare:workers";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (request: Request) => {
  return realFetch((env as unknown as { OUTSIDE_URL: string }).OUTSIDE_URL, {
    method: "POST",
    headers: {
      "X-Url": request.url,
      Authorization: request.headers.get("Authorization") ?? "",
      "Content-Type": request.headers.get("Content-Type") ?? "",
    },
    body: await request.text(),
    signal: request.signal,
    redirect: "manual",
  });
}) as typeof fetch;

export * from "../../src/adapters/cloudflare/worker.js";
export { default } from "../../src/adapters/cloudflare/worker.js";
