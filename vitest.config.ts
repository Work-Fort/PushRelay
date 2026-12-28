import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/{core,adapters,scripts}/**/*.test.ts"],
        },
      },
      {
        // Runs the Worker of wrangler.toml in workerd.
        test: {
          name: "worker",
          include: ["test/worker/**/*.test.ts"],
          hookTimeout: 60_000,
          // Each new Durable Object is a new SQLite file, slow on a busy disk.
          testTimeout: 30_000,
        },
      },
    ],
  },
});
