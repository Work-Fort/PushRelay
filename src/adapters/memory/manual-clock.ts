import type { ClockPort, EpochMillis } from "../../core/index.js";

/** Stands still until told otherwise. */
export class ManualClock implements ClockPort {
  #now: EpochMillis;

  constructor(start: EpochMillis = Date.UTC(2030, 0, 1)) {
    this.#now = start;
  }

  now(): EpochMillis {
    return this.#now;
  }

  advance(millis: number): void {
    this.#now += millis;
  }
}
