import { isIP } from "node:net";

export interface ClientAddressConfig {
  /**
   * The header in which the operator's own proxy gives the client's address.
   * Null if there is none: then only the connection counts, whatever headers a
   * request has.
   */
  readonly header: string | null;
  /**
   * How many proxies of the operator add to the header. What the client sent
   * itself is further left than their entries.
   */
  readonly trustedHops: number;
}

/**
 * The client's address, or null if it isn't known. A header without a usable
 * entry doesn't fall back to the connection, which is only the proxy's.
 */
export function clientAddressOf(
  headers: Headers,
  connectionAddress: string | undefined,
  { header, trustedHops }: ClientAddressConfig,
): string | null {
  if (header === null) return connectionAddress ?? null;
  // Repeated headers are joined in order, so the last entry is the last added.
  const entries = headers.get(header)?.split(",") ?? [];
  const address = entries.at(-trustedHops)?.trim() ?? "";
  return isIP(address) === 0 ? null : address;
}
