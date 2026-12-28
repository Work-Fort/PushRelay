import type { ClockPort } from "../core/index.js";

export const systemClock: ClockPort = { now: () => Date.now() };
