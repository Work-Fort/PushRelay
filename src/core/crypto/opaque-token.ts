import type { Shard } from "../domain/models.js";
import { toBase64Url } from "./encoding.js";

const pattern = /^pr1_([0-9a-f]{2})_[A-Za-z0-9_-]{43}$/;

const randomBytes = (length: number) =>
  crypto.getRandomValues(new Uint8Array(length));

function shardOf(byte: number): Shard {
  return byte.toString(16).padStart(2, "0") as Shard;
}

/** All 256 shards, in order. */
export const allShards: readonly Shard[] = Array.from(
  { length: 256 },
  (_, index) => shardOf(index),
);

/** A random one of the 256 shards, "00" to "ff". */
export function randomShard(): Shard {
  const [byte = 0] = randomBytes(1);
  return shardOf(byte);
}

/** 256 random bits as base64url. */
export function randomSecret(): string {
  return toBase64Url(randomBytes(32));
}

/**
 * A secret that names the shard where its state is: "pr1_<shard>_<secret>". The
 * shard is only a route. What the token may do depends on its stored hash.
 */
export function createOpaqueToken(shard: Shard): string {
  return `pr1_${shard}_${randomSecret()}`;
}

/** The shard of a token, or null if it isn't one of the relay's tokens. */
export function shardOfToken(token: string): Shard | null {
  return (pattern.exec(token)?.[1] as Shard | undefined) ?? null;
}
