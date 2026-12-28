import { DurableObject } from "cloudflare:workers";
import type { Shard } from "../../core/index.js";

/** Remembers which shard a sweep did last. The shards keep their own state. */
export class KeyRotationObject extends DurableObject {
  loadCursor(): Shard | null {
    return this.ctx.storage.kv.get<Shard>("cursor") ?? null;
  }

  saveCursor(shard: Shard): void {
    this.ctx.storage.kv.put<Shard>("cursor", shard);
  }
}
