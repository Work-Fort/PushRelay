import type { EpochMillis } from "../../core/index.js";
import { isObject } from "../fcm/token-protocol.js";
import { nobody } from "./config.js";
import { DependencyError, parseJson, type GoogleClient } from "./google.js";

const storageOrigin = "https://storage.googleapis.com";

/** Names that can be claimed once, as objects that are only ever created. */
export class OnceStore {
  readonly #send: ReturnType<GoogleClient["api"]>;

  constructor(
    google: GoogleClient,
    private readonly bucket: string,
  ) {
    this.#send = google.api("nonces", storageOrigin);
  }

  /**
   * False if it was claimed before. Throws if that isn't certain, also when the
   * object may have been created.
   */
  async claim(name: `nonces/${string}` | `forced-refresh/${number}`) {
    const { status } = await this.#send(
      `/upload/storage/v1/b/${this.bucket}/o?uploadType=media&name=${name}&ifGenerationMatch=0`,
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: "",
      },
    );
    if (status === 200) return true;
    if (status === 412) return false;
    throw new DependencyError("nonces", "status", status);
  }
}

/** Which side may act. Written by whoever switches sides, never by the broker. */
export interface ActiveSide {
  readonly active: string;
  readonly turn: bigint;
  readonly earliestActivationAt: EpochMillis;
}

export class ActiveSideRecord {
  readonly #send: ReturnType<GoogleClient["api"]>;
  readonly #path: string;

  constructor(
    google: GoogleClient,
    { bucket, object }: { readonly bucket: string; readonly object: string },
    private readonly sides: ReadonlySet<string>,
  ) {
    this.#send = google.api("active_side", storageOrigin);
    this.#path = `/storage/v1/b/${bucket}/o/${encodeURIComponent(object)}?alt=media`;
  }

  /** Always asks the storage. */
  async read(): Promise<ActiveSide> {
    const { status, text } = await this.#send(this.#path, {
      headers: { "Cache-Control": "no-store" },
    });
    if (status !== 200) {
      throw new DependencyError("active_side", "status", status);
    }
    const record = parseJson("active_side", text);
    const {
      active,
      turn,
      earliest_activation_at: earliest,
      ...others
    } = isObject(record) ? record : {};
    const earliestActivationAt = parseTime(earliest);
    if (
      typeof active !== "string" ||
      !(active === nobody || this.sides.has(active)) ||
      typeof turn !== "number" ||
      !Number.isSafeInteger(turn) ||
      turn < 1 ||
      earliestActivationAt === null ||
      // It could say something that this version would have to respect.
      Object.keys(others).length > 0
    ) {
      throw new DependencyError("active_side", "bad_answer");
    }
    return { active, turn: BigInt(turn), earliestActivationAt };
  }
}

/** Reads an RFC 3339 timestamp, or null. */
export function parseTime(value: unknown): EpochMillis | null {
  if (typeof value !== "string") return null;
  const [, date] =
    /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.exec(
      value,
    ) ?? [];
  const day = Date.parse(`${date}T00:00:00Z`);
  // Date.parse may take February 30 for a day in March.
  if (Number.isNaN(day) || !new Date(day).toISOString().startsWith(`${date}T`)) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}
