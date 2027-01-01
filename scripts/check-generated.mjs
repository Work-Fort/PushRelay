#!/usr/bin/env node
// Fails when src/gen/ isn't what buf generates from proto/.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** @param {string} directory */
const read = (directory) =>
  JSON.stringify(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [file.slice(directory.length), readFileSync(file, "utf8")]),
  );

const output = mkdtempSync(join(tmpdir(), "push-relay-gen-"));
try {
  const buf = (/** @type {string[]} */ ...args) =>
    execFileSync("buf", args, { cwd: root, stdio: "inherit" });
  buf("lint", "proto");
  buf("generate", "--output", output);
  if (read(join(output, "src/gen")) !== read(join(root, "src/gen"))) {
    console.error("src/gen is outdated: run `npm run generate`");
    process.exitCode = 1;
  } else {
    console.log("Generated code is up to date.");
  }
} finally {
  rmSync(output, { recursive: true });
}
