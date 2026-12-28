import { ConfigurationError } from "../domain/errors.js";

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Checks a configured origin such as "https://relay.example.com": https (http
 * only for loopback), with no path, query, credentials or trailing slash.
 */
export function parseOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigurationError("origin is not a URL");
  }
  if (url.origin !== value) {
    throw new ConfigurationError("origin must be only scheme, host and port");
  }
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && loopbackHosts.has(url.hostname));
  if (!secure) throw new ConfigurationError("origin must use https");
  return url.origin;
}
