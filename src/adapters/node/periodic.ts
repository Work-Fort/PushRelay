import type { EventPort } from "../../core/index.js";

export interface PeriodicTask {
  /** Starts no more runs. Resolves when the current one has ended. */
  stop(): Promise<void>;
}

/** Runs `work` now, and again each time `intervalMillis` after its last end. */
export function startPeriodicTask(
  work: () => Promise<unknown>,
  intervalMillis: number,
  events: EventPort,
): PeriodicTask {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void>;
  const run = async () => {
    try {
      await work();
    } catch (error) {
      events.report({
        type: "internal_error",
        route: "scheduled",
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    if (!stopped) timer = setTimeout(() => (current = run()), intervalMillis);
  };
  current = run();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      return current;
    },
  };
}
