// Loaded with `node --import` before the real server: sends what is meant for
// Google to the test at FAKE_GOOGLE_URL, and lets nothing else out.
const target = process.env["FAKE_GOOGLE_URL"] ?? "";
const realFetch = globalThis.fetch;

/**
 * @param {string | URL | Request} input
 * @param {RequestInit} [init]
 */
async function fetchFromTest(input, init) {
  const request = new Request(input, init);
  return realFetch(target, {
    method: "POST",
    headers: {
      "X-Url": request.url,
      "X-Method": request.method,
      "Cache-Control": request.headers.get("Cache-Control") ?? "",
      "Metadata-Flavor": request.headers.get("Metadata-Flavor") ?? "",
      Authorization: request.headers.get("Authorization") ?? "",
      "Content-Type": request.headers.get("Content-Type") ?? "",
    },
    body: await request.text(),
    signal: request.signal,
    redirect: "manual",
  });
}

globalThis.fetch = /** @type {any} */ (fetchFromTest);
