import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BreakingChangeError,
  formatPlan,
  isReleasePath,
  latestTag,
  planRelease,
} from "../../scripts/release-plan.mjs";

const script = fileURLToPath(
  new URL("../../scripts/release-plan.mjs", import.meta.url),
);

const commit = (message: string, ...files: string[]) => ({
  sha: "a".repeat(40),
  message,
  files: files.length > 0 ? files : ["src/core/index.ts"],
});

const plan = (
  previousTag: string,
  commits: ReturnType<typeof commit>[],
  options: { allowMajorBump?: boolean; headTag?: string } = {},
) =>
  planRelease({
    sha: "b".repeat(40),
    headTag: "",
    previousTag,
    commits,
    allowMajorBump: false,
    ...options,
  });

describe("release plan", () => {
  it.each([
    ["the first release after a feature", "", ["ci: a", "fix: b", "feat: c"], "v0.1.0"],
    ["the first release after a fix", "", ["fix: a"], "v0.0.1"],
    ["the first release without either", "", ["chore: a"], ""],
    ["a feature", "v1.2.3", ["fix: a", "feat(core): b"], "v1.3.0"],
    ["a fix", "v1.2.3", ["fix(core): a"], "v1.2.4"],
    ["a faster version", "v1.2.3", ["perf: a"], "v1.2.4"],
    ["a revert", "v1.2.3", ["revert: a"], "v1.2.4"],
    ["other types", "v1.2.3", ["docs: a", "chore: b", "ci: c", "Merge d"], ""],
    ["types that only look alike", "v1.2.3", ["feature: a", "fixup: b"], ""],
    ["no commits", "v1.2.3", [], ""],
  ])("handles %s", (_, previousTag, messages, tag) => {
    expect(plan(previousTag, messages.map((message) => commit(message)))).toEqual({
      shouldRelease: tag !== "",
      version: tag.slice(1),
      tag,
      previousTag,
      sha: "b".repeat(40),
    });
  });

  it("ignores commits that change nothing that is released", () => {
    expect(plan("v1.2.3", [commit("feat: a", "docs/a.md", "test/a.ts")]).tag).toBe("");
    expect(
      plan("v1.2.3", [commit("feat: a", "README.md"), commit("fix: b", "docs/a.md", "Dockerfile")])
        .tag,
    ).toBe("v1.2.4");
  });

  it.each([
    "feat!: a",
    "chore(deps)!: a",
    "fix: a\n\nBREAKING CHANGE: b",
    "fix: a\n\nText.\nBREAKING-CHANGE: b",
  ])("refuses the breaking change %j unless it is allowed", (message) => {
    const commits = [commit("docs: z"), commit(message)];
    expect(() => plan("v1.2.3", commits)).toThrow(BreakingChangeError);
    expect(plan("v1.2.3", commits, { allowMajorBump: true }).tag).toBe("v2.0.0");
  });

  it("refuses a breaking change also where it changes nothing that is released", () => {
    const commits = [commit("docs!: a", "docs/a.md")];
    expect(() => plan("", commits)).toThrow(BreakingChangeError);
    expect(plan("v1.2.3", commits, { allowMajorBump: true }).tag).toBe("");
  });

  it.each(["feat: a! b", "docs: describe BREAKING CHANGE: footers", "fix: a\n\nBREAKING CHANGES"])(
    "doesn't take %j for a breaking change",
    (message) => {
      expect(() => plan("v1.2.3", [commit(message)])).not.toThrow();
    },
  );

  it("keeps the version of a HEAD that is already tagged", () => {
    expect(plan("v1.2.3", [commit("feat: a")], { headTag: "v1.3.0" })).toMatchObject({
      shouldRelease: true,
      tag: "v1.3.0",
      previousTag: "v1.2.3",
    });
    expect(() => plan("v1.2.3", [commit("feat!: a")], { headTag: "v2.0.0" })).toThrow(
      BreakingChangeError,
    );
  });

  it("orders tags as versions, and only those of releases", () => {
    expect(latestTag(["v0.9.0", "v0.10.0", "v0.2.11", "v1.0.0-rc.1", "v2", "3.0.0", ""])).toBe(
      "v0.10.0",
    );
    expect(latestTag(["v0.0.0"])).toBe("v0.0.0");
    expect(latestTag([])).toBe("");
  });

  it.each([
    ["src/core/a.ts", true],
    ["proto/buf.yaml", true],
    ["package.json", true],
    ["package-lock.json", true],
    ["wrangler.toml", true],
    ["wrangler.jsonc", true],
    ["Dockerfile", true],
    ["Dockerfile.token-broker", true],
    ["tsconfig.json", true],
    ["tsconfig.node.json", true],
    ["mise.toml", true],
    ["test/src/a.ts", false],
    ["docs/package.json", false],
    [".github/workflows/ci.yml", false],
    ["scripts/release-plan.mjs", false],
  ])("knows whether %s is released", (file, expected) => {
    expect(isReleasePath(file)).toBe(expected);
  });

  it("formats a plan without a release", () => {
    expect(formatPlan(plan("v1.2.3", []))).toBe(
      `should_release=false\nversion=\ntag=\nprevious_tag=v1.2.3\nsha=${"b".repeat(40)}\n`,
    );
  });
});

describe("release plan of a repository", () => {
  let repository: string;
  beforeEach(() => {
    repository = mkdtempSync(join(tmpdir(), "push-relay-release-"));
    git("init", "--quiet", "--initial-branch=master");
  });
  afterEach(() => rmSync(repository, { recursive: true }));

  // Without the settings of whoever runs the tests, or of a CI job.
  const env = {
    PATH: process.env["PATH"],
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };

  function git(...args: string[]) {
    const result = spawnSync("git", args, { cwd: repository, env, encoding: "utf8" });
    expect(result.stderr + result.error).toBe("undefined");
    return result.stdout.trim();
  }

  function change(message: string, file: string) {
    mkdirSync(dirname(join(repository, file)), { recursive: true });
    writeFileSync(join(repository, file), message);
    git("add", ".");
    git("commit", "--quiet", "-m", message);
  }

  function run(extra: Record<string, string> = {}, cwd = repository) {
    const result = spawnSync(process.execPath, [script], {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
    });
    const lines = result.stdout.trim().split("\n");
    return { ...result, plan: Object.fromEntries(lines.map((line) => line.split("="))) };
  }

  it("starts with v0.1.0 when a feature is followed by a CI change", () => {
    change("chore: start", "README.md");
    change("feat: add the relay", "src/a.ts");
    change("ci: add releases", ".github/workflows/release.yml");
    const output = join(repository, "output");
    writeFileSync(output, "earlier=1\n");
    const result = run({ GITHUB_OUTPUT: output });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.plan).toEqual({
      should_release: "true",
      version: "0.1.0",
      tag: "v0.1.0",
      previous_tag: "",
      sha: git("rev-parse", "HEAD"),
    });
    expect(readFileSync(output, "utf8")).toBe(`earlier=1\n${result.stdout}`);
  });

  it("counts from the latest tag, and repeats the plan of a tagged HEAD", () => {
    change("feat: a", "src/a.ts");
    git("tag", "-a", "v0.9.0", "-m", "v0.9.0");
    change("feat: b", "src/b.ts");
    git("tag", "v0.10.0");
    change("docs: c", "docs/c.md");
    expect(run().plan).toMatchObject({ should_release: "false", previous_tag: "v0.10.0" });

    change("fix: d", "src/a file\twith ü.ts");
    const expected = { should_release: "true", tag: "v0.10.1", previous_tag: "v0.10.0" };
    expect(run().plan).toMatchObject(expected);
    git("tag", "-a", "v0.10.1", "-m", "v0.10.1");
    expect(run().plan).toMatchObject(expected);
  });

  it("reads the commits of merged branches, and merge commits themselves", () => {
    change("feat: a", "src/a.ts");
    git("tag", "v0.1.0");
    git("switch", "--quiet", "-c", "one");
    change("fix: b", "src/b.ts");
    git("switch", "--quiet", "master");
    change("docs: c", "docs/c.md");
    git("merge", "--quiet", "--no-ff", "-m", "Merge one (#1)", "one");
    expect(run().plan).toMatchObject({ tag: "v0.1.1" });

    git("switch", "--quiet", "-c", "two");
    change("wip", "src/d.ts");
    git("switch", "--quiet", "master");
    git("merge", "--quiet", "--no-ff", "-m", "feat: d (#2)", "two");
    expect(run().plan).toMatchObject({ tag: "v0.2.0" });
  });

  it("refuses a breaking change on a merged branch unless it is allowed", () => {
    change("feat: a", "src/a.ts");
    git("tag", "v0.1.0");
    git("switch", "--quiet", "-c", "one");
    change("fix: b\n\nText.\n\nBREAKING CHANGE: c", "src/b.ts");
    git("switch", "--quiet", "master");
    git("merge", "--quiet", "--no-ff", "-m", "Merge one (#1)", "one");
    for (const extra of [{}, { ALLOW_MAJOR_BUMP: "1" }]) {
      const result = run(extra);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("fix: b");
    }
    expect(run({ ALLOW_MAJOR_BUMP: "true" }).plan).toMatchObject({ tag: "v1.0.0" });
  });

  it("refuses a shallow clone, whose missing commits it couldn't check", () => {
    change("feat: a", "src/a.ts");
    change("fix: b", "src/a.ts");
    const clone = join(repository, "clone");
    git("clone", "--quiet", "--depth=1", pathToFileURL(repository).href, clone);
    const result = run({}, clone);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("shallow");
  });
});
