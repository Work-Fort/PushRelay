import { RelayError } from "../domain/errors.js";
import type { Provider } from "../domain/models.js";
import { hashSecret } from "../crypto/secret-hash.js";
import type { RateLimiterPort } from "../ports/index.js";

export interface Quota {
  readonly limit: number;
  readonly windowSeconds: number;
}

const perMinute = (limit: number): Quota => ({ limit, windowSeconds: 60 });
const perHour = (limit: number): Quota => ({ limit, windowSeconds: 3600 });

/**
 * How much is allowed, and to whom. A sender key costs nothing to make, so the
 * limits per target and in total are the ones that a new key doesn't escape.
 */
export const defaultQuotas = {
  /** Requests of one address without a wake token. */
  "manage-address": perMinute(120),
  /** Requests of one device credential. */
  "manage-device": perMinute(60),
  /** Challenges asked for by one address. */
  "challenge-address": perHour(30),
  /** Challenges to one provider token, from the first one on. */
  "challenge-target": perHour(6),
  /** All challenges. */
  "challenge-total": perMinute(600),
  /** One address may be the exit of many Forts. */
  "wake-address": perMinute(6000),
  "wake-sender": perMinute(600),
  "wake-registration": perMinute(30),
  /** Wakes of one provider token, by all of its registrations. */
  "wake-target": perMinute(60),
  /** High-priority wakes of one provider token. Beyond it they are normal. */
  "wake-target-high": perHour(60),
  /** All wakes. The ceiling for what the providers get. */
  "wake-total": perMinute(30_000),
} as const satisfies Record<string, Quota>;

export type QuotaName = keyof typeof defaultQuotas;
export type Quotas = Readonly<Record<QuotaName, Quota>>;

export class Limits {
  readonly #quotas: Quotas;

  constructor(
    private readonly limiter: RateLimiterPort,
    quotas: Partial<Quotas> = {},
  ) {
    this.#quotas = { ...defaultQuotas, ...quotas };
  }

  /** Counts one use of each quota, in order, until one is exhausted. */
  async take(
    ...uses: readonly (readonly [name: QuotaName, key: string])[]
  ): Promise<void> {
    for (const [name, key] of uses) {
      const decision = await this.#use(name, key);
      if (!decision.allowed) {
        throw RelayError.rateLimited(decision.retryAfterSeconds);
      }
    }
  }

  /** Counts one use and says whether it was within the quota. */
  async allows(name: QuotaName, key: string): Promise<boolean> {
    return (await this.#use(name, key)).allowed;
  }

  async #use(name: QuotaName, key: string) {
    return this.limiter.take({
      bucket: name,
      key: await hashSecret(key),
      ...this.#quotas[name],
    });
  }
}

/** The key of the quotas per target. */
export const targetKey = (provider: Provider, providerToken: string) =>
  `${provider}:${providerToken}`;

/**
 * The key of the quotas per address. An IPv6 user has at least a whole /64, so
 * that is what counts. Requests without a known address share one key.
 */
export function addressKey(address: string | null): string {
  if (!address) return "unknown";
  if (!address.includes(":")) return address;
  try {
    // The URL parser writes every IPv6 address in one way.
    const host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    const [head = "", tail] = host.split("::");
    const groups = head === "" ? [] : head.split(":");
    if (tail !== undefined) {
      const after = tail === "" ? 0 : tail.split(":").length;
      groups.push(...Array<string>(8 - groups.length - after).fill("0"));
      if (tail !== "") groups.push(...tail.split(":"));
    }
    // ::ffff:a.b.c.d is an IPv4 address.
    if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
      return groups.join(":");
    }
    return groups.slice(0, 4).join(":");
  } catch {
    return address;
  }
}
