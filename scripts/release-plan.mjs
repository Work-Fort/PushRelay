#!/usr/bin/env node
// Decides whether HEAD gets a release, and which version. Prints the plan as
// key=value lines, and appends them to the file that GITHUB_OUTPUT names.
//
//   node scripts/release-plan.mjs
//
// Fails when a commit since the previous release announces a breaking change,
// unless ALLOW_MAJOR_BUMP is "true".
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Only commits that change one of these files or directories count for a version. */
const releasePaths = [
  /^src\//,
  /^proto\//,
  /^package(-lock)?\.json$/,
  /^wrangler\.(toml|jsonc)$/,
  /^Dockerfile(\.token-broker)?$/,
  /^tsconfig[^/]*\.json$/,
  /^mise\.toml$/,
];

/**
 * @typedef {{ sha: string, message: string, files: string[] }} Commit
 * @typedef {[major: number, minor: number, patch: number]} Version
 * @typedef {{
 *   shouldRelease: boolean,
 *   version: string,
 *   tag: string,
 *   previousTag: string,
 *   sha: string,
 * }} Plan `version` and `tag` are empty without a release, `previousTag` before the first one.
 */

/** Refuses a release that nobody has allowed. */
export class BreakingChangeError extends Error {
  /** @param {Commit[]} commits */
  constructor(commits) {
    super(
      [
        "Breaking changes need ALLOW_MAJOR_BUMP=true:",
        ...commits.map((commit) => `  ${commit.sha.slice(0, 12)} ${subject(commit)}`),
      ].join("\n"),
    );
    this.name = "BreakingChangeError";
  }
}

/** @param {Commit} commit */
function subject(commit) {
  return commit.message.split("\n", 1)[0] ?? "";
}

/** @param {Commit} commit */
export function isBreaking(commit) {
  return (
    /^[a-z]+(\([^)]+\))?!:/.test(subject(commit)) ||
    /^BREAKING[ -]CHANGE:/m.test(commit.message)
  );
}

/** @param {string} file */
export function isReleasePath(file) {
  return releasePaths.some((path) => path.test(file));
}

/**
 * Returns null for what isn't a release's tag, such as `v1.0.0-rc.1`.
 * @param {string} tag
 * @returns {Version | null}
 */
export function parseTag(tag) {
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag);
  return match && [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Returns the tag with the highest version, or "" if there is none.
 * @param {string[]} tags
 */
export function latestTag(tags) {
  let latest = "";
  /** @type {Version} */
  let highest = [-1, 0, 0];
  for (const tag of tags) {
    const version = parseTag(tag);
    if (!version) continue;
    const order =
      version[0] - highest[0] || version[1] - highest[1] || version[2] - highest[2];
    if (order > 0) [latest, highest] = [tag, version];
  }
  return latest;
}

/**
 * Returns the version after `previousTag`, or null if the commits need none.
 * @param {string} previousTag
 * @param {Commit[]} commits
 */
export function nextVersion(previousTag, commits) {
  const [major, minor, patch] = parseTag(previousTag) ?? [0, 0, 0];
  const relevant = commits.filter((commit) => commit.files.some(isReleasePath));
  /** @param {RegExp} type */
  const has = (type) => relevant.some((commit) => type.test(subject(commit)));

  if (relevant.some(isBreaking)) return `${major + 1}.0.0`;
  if (has(/^feat(\([^)]+\))?:/)) return `${major}.${minor + 1}.0`;
  if (has(/^(fix|perf|revert)(\([^)]+\))?:/)) return `${major}.${minor}.${patch + 1}`;
  return null;
}

/**
 * @param {{
 *   sha: string,
 *   headTag: string,
 *   previousTag: string,
 *   commits: Commit[],
 *   allowMajorBump: boolean,
 * }} input `headTag` is the release's tag that HEAD already has, or "". The
 *   commits are all from `previousTag`, which is never `headTag`, to HEAD.
 * @returns {Plan}
 */
export function planRelease({ sha, headTag, previousTag, commits, allowMajorBump }) {
  const breaking = commits.filter(isBreaking);
  if (breaking.length > 0 && !allowMajorBump) throw new BreakingChangeError(breaking);

  // With a tag, an earlier run got at least that far: finish the same release.
  const version = headTag ? headTag.slice(1) : nextVersion(previousTag, commits);
  return {
    shouldRelease: version !== null,
    version: version ?? "",
    tag: version === null ? "" : `v${version}`,
    previousTag,
    sha,
  };
}

/** @param {Plan} plan */
export function formatPlan(plan) {
  return [
    `should_release=${plan.shouldRelease}`,
    `version=${plan.version}`,
    `tag=${plan.tag}`,
    `previous_tag=${plan.previousTag}`,
    `sha=${plan.sha}`,
    "",
  ].join("\n");
}

/** @param {string[]} args */
function git(...args) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 30 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

/**
 * Reads messages and files separately, each ended by a NUL, which neither can
 * contain. So no message can hide another commit.
 * @param {string} range
 * @returns {Commit[]}
 */
function readCommits(range) {
  /** @type {Map<string, Commit>} */
  const commits = new Map();
  for (const entry of git("log", "-z", "--format=%H%n%B", range, "--").split("\0")) {
    if (!entry) continue;
    const end = entry.indexOf("\n");
    const sha = entry.slice(0, end);
    commits.set(sha, { sha, message: entry.slice(end + 1), files: [] });
  }

  // A merge commit has the files that it changed on the branch it was merged into.
  const names = git(
    ...["log", "-z", "--format=commit:%H", "--name-only", "--no-renames"],
    ...["--diff-merges=first-parent", range, "--"],
  );
  /** @type {Commit | undefined} */
  let commit;
  for (const entry of names.split("\0")) {
    const name = entry.replace(/^\n/, "");
    const next = name.startsWith("commit:") && commits.get(name.slice(7));
    if (next) commit = next;
    else if (name) commit?.files.push(name);
  }
  return [...commits.values()];
}

function main() {
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") {
    throw new Error("The clone is shallow. Fetch the whole history and its tags.");
  }
  /** @param {string} filter */
  const tags = (filter) => git("tag", filter, "HEAD").split("\n");
  const atHead = tags("--points-at");
  const previousTag = latestTag(tags("--merged").filter((tag) => !atHead.includes(tag)));

  const output = formatPlan(
    planRelease({
      sha: git("rev-parse", "HEAD").trim(),
      headTag: latestTag(atHead),
      previousTag,
      commits: readCommits(previousTag ? `refs/tags/${previousTag}..HEAD` : "HEAD"),
      allowMajorBump: process.env["ALLOW_MAJOR_BUMP"] === "true",
    }),
  );
  process.stdout.write(output);
  const file = process.env["GITHUB_OUTPUT"];
  if (file) appendFileSync(file, output);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
