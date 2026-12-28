/** Short, so that a load balancer's own timeout isn't reached first. */
const timeoutMillis = 2_000;
const cacheMillis = 1_000;

/**
 * Asks `check` at most once at a time and once a second, because anyone may ask
 * for the result. False if it fails or takes too long.
 */
export function createReadiness(
  check: () => Promise<boolean>,
): () => Promise<boolean> {
  let latest: Promise<boolean> | null = null;
  return () => {
    if (latest) return latest;
    let timer: NodeJS.Timeout | undefined;
    const result = Promise.race([
      check().catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(resolve, timeoutMillis, false);
      }),
    ]).finally(() => {
      clearTimeout(timer);
      setTimeout(() => (latest = null), cacheMillis).unref();
    });
    latest = result;
    return result;
  };
}
