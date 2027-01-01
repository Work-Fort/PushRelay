import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkCoreBoundary } from "../../scripts/check-core-boundary.mjs";

const script = fileURLToPath(
  new URL("../../scripts/check-core-boundary.mjs", import.meta.url),
);

let core: string;
beforeEach(() => {
  core = join(mkdtempSync(join(tmpdir(), "push-relay-boundary-")), "core");
  mkdirSync(core);
});
afterEach(() => rmSync(dirname(core), { recursive: true }));

function write(file: string, text: string) {
  mkdirSync(dirname(join(core, file)), { recursive: true });
  writeFileSync(join(core, file), text);
}

const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

describe("core boundary guard", () => {
  it("passes for the real core", () => {
    const result = run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("allows the core's own files and pure packages", () => {
    write(
      "http/a.ts",
      `import { b } from "../domain/b.js";
       import type { Message } from "@bufbuild/protobuf";
       import { timestampNow } from "@bufbuild/protobuf/wkt";
       export * from "@workfort/proto";
       import { jwtVerify } from "jose";
       // import "node:fs";
       const text = 'import "node:fs"';`,
    );
    expect(checkCoreBoundary(core)).toEqual({ files: 1, violations: [] });
  });

  it.each([
    ["cloudflare:workers", "Cloudflare runtime or package"],
    ["@cloudflare/workers-types", "Cloudflare runtime or package"],
    ["wrangler", "Cloudflare tooling"],
    ["node:crypto", "Node built-in"],
    ["node:made-up", "Node built-in"],
    ["fs", "Node built-in"],
    ["fs/promises", "Node built-in"],
    ["crypto", "Node built-in"],
    ["http", "Node built-in"],
    ["../adapters/memory/index.js", "leaves the core"],
    ["../core-extra/a.js", "leaves the core"],
    ["/etc/a.js", "not an allowed package"],
    ["left-pad", "not an allowed package"],
    ["@workfort/proto-extra", "not an allowed package"],
  ])("refuses %s", (specifier, reason) => {
    write("a.ts", `\nimport { x } from "${specifier}";`);
    expect(checkCoreBoundary(core).violations).toEqual([
      { file: "a.ts", line: 2, specifier, reason },
    ]);
  });

  it.each([
    `import "node:fs";`,
    `import type { Stats } from "node:fs";`,
    `export { readFile } from "node:fs";`,
    `export * from "node:fs";`,
    `const fs = await import("node:fs");`,
    "const fs = await import(`node:fs`);",
    `const fs = require("node:fs");`,
    `import fs = require("node:fs");`,
    `type Stats = import("node:fs").Stats;`,
    `/// <reference types="node:fs" />`,
  ])("finds the import in %s", (text) => {
    write("deep/er/a.mts", text);
    expect(checkCoreBoundary(core).violations).toMatchObject([
      { specifier: "node:fs", reason: "Node built-in" },
    ]);
  });

  it("refuses an import that it can't read", () => {
    write("a.ts", "await import(name);");
    expect(checkCoreBoundary(core).violations).toHaveLength(1);
  });

  it("exits with 1 for a violation and for an empty core", () => {
    expect(run(core).status).toBe(1);
    write("a.ts", `import "cloudflare:workers";`);
    const result = run(core);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`a.ts:1: "cloudflare:workers"`);
  });
});
