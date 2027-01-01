#!/usr/bin/env node
// Fails when something under src/core/ imports what isn't portable. The core may
// import only its own files and the packages in `allowedPackages`; everything
// else is refused, above all Cloudflare packages and Node built-ins.
//
//   node scripts/check-core-boundary.mjs [core directory]
import { readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";
// TypeScript 7 has no parser API like this one.
import ts from "@typescript/typescript6";

/** Pure packages that need no runtime beyond web standards. */
const allowedPackages = ["@bufbuild/protobuf", "@workfort/proto", "jose"];

const sourceFile = /\.[cm]?[jt]sx?$/;

/**
 * @typedef {{ file: string, line: number, specifier: string, reason: string }} Violation
 */

/**
 * @param {string} specifier
 * @param {string} name
 */
function isFromPackage(specifier, name) {
  return specifier === name || specifier.startsWith(`${name}/`);
}

/**
 * Says why an import isn't allowed, or returns null if it is.
 * @param {string} specifier
 * @param {string} file
 * @param {string} coreDir
 */
function refusal(specifier, file, coreDir) {
  if (specifier.startsWith("cloudflare:") || specifier.startsWith("@cloudflare/")) {
    return "Cloudflare runtime or package";
  }
  if (isFromPackage(specifier, "wrangler")) return "Cloudflare tooling";
  if (isBuiltin(specifier) || specifier.startsWith("node:")) {
    return "Node built-in";
  }
  if (/^\.\.?(\/|$)/.test(specifier)) {
    const target = resolve(dirname(file), specifier);
    return target === coreDir || target.startsWith(coreDir + sep)
      ? null
      : "leaves the core";
  }
  return allowedPackages.some((name) => isFromPackage(specifier, name))
    ? null
    : "not an allowed package";
}

/**
 * Finds every module reference in a file: static, type-only and dynamic imports,
 * re-exports, require() and reference directives.
 * @param {string} file
 * @param {string} text
 * @returns {{ specifier: string | null, position: number }[]}
 */
function moduleReferences(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  /** @type {{ specifier: string | null, position: number }[]} */
  const found = [
    ...source.typeReferenceDirectives,
    ...source.referencedFiles.map((reference) => ({
      ...reference,
      fileName: reference.fileName.startsWith(".")
        ? reference.fileName
        : `./${reference.fileName}`,
    })),
  ].map(({ fileName, pos }) => ({ specifier: fileName, position: pos }));

  /** @param {ts.Node | undefined} node */
  const add = (node) => {
    if (!node) return;
    found.push({
      specifier: ts.isStringLiteralLike(node) ? node.text : null,
      position: node.getStart(source),
    });
  };

  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier);
    } else if (ts.isExternalModuleReference(node)) {
      add(node.expression);
    } else if (ts.isImportTypeNode(node)) {
      add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      add(node.arguments[0] ?? node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * @param {string} directory
 * @returns {{ files: number, violations: Violation[] }}
 */
export function checkCoreBoundary(directory) {
  const coreDir = resolve(directory);
  const files = readdirSync(coreDir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && sourceFile.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

  /** @type {Violation[]} */
  const violations = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const { specifier, position } of moduleReferences(file, text)) {
      const reason =
        specifier === null
          ? "import that can't be checked"
          : refusal(specifier, file, coreDir);
      if (reason === null) continue;
      violations.push({
        file: relative(coreDir, file),
        line: text.slice(0, position).split("\n").length,
        specifier: specifier ?? "(computed)",
        reason,
      });
    }
  }
  return { files: files.length, violations };
}

/** @param {string} directory */
function main(directory) {
  const { files, violations } = checkCoreBoundary(directory);
  for (const { file, line, specifier, reason } of violations) {
    console.error(`${join(directory, file)}:${line}: "${specifier}": ${reason}`);
  }
  if (files === 0) console.error(`${directory}: no source files to check`);
  if (files === 0 || violations.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(`Core boundary holds in ${files} files.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(
    process.argv[2] ??
      relative(process.cwd(), fileURLToPath(new URL("../src/core", import.meta.url))),
  );
}
