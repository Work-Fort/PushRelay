import type { EpochMillis } from "../domain/models.js";

export interface ClockPort {
  now(): EpochMillis;
}
