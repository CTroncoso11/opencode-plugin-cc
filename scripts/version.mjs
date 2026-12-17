// @ts-check
// The root package.json holds the version. `node scripts/version.mjs` copies it
// into every other file that repeats it; `--check` fails when one has drifted.
// The files come from the extra-files of release-please-config.json, so the
// release PR and this script always update the same places.

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** @typedef {{ file: string, jsonpath: string }} VersionTarget */
/** @typedef {VersionTarget & { found: unknown, expected: string }} Drift */

/** Fields that release-please's node strategy updates without an extra-files entry. */
const IMPLICIT_TARGETS = [
  { file: "package-lock.json", jsonpath: "$.version" },
  { file: "package-lock.json", jsonpath: "$.packages[''].version" },
  { file: ".release-please-manifest.json", jsonpath: "$['.']" },
];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Split the JSONPath subset used in release-please-config.json into keys:
 * `$`, then `.name`, `['name']`, `["name"]` or `[0]` segments.
 * @param {string} jsonpath
 * @returns {Array<string | number>}
 */
export function parseJsonPath(jsonpath) {
  const segment = /\.([A-Za-z_$][\w$-]*)|\['([^']*)'\]|\["([^"]*)"\]|\[(\d+)\]/y;
  if (!jsonpath.startsWith("$")) throw new Error(`JSONPath "${jsonpath}" must start with "$".`);
  /** @type {Array<string | number>} */
  const keys = [];
  segment.lastIndex = 1;
  while (segment.lastIndex < jsonpath.length) {
    const start = segment.lastIndex;
    const match = segment.exec(jsonpath);
    if (!match) throw new Error(`Unsupported JSONPath "${jsonpath}" at offset ${start}.`);
    const [, dotted, single, double, index] = match;
    keys.push(index !== undefined ? Number(index) : (dotted ?? single ?? double ?? ""));
  }
  if (keys.length === 0) throw new Error(`JSONPath "${jsonpath}" names no field.`);
  return keys;
}

/**
 * The container that holds the last key of `keys`, or undefined when a step is missing.
 * @param {unknown} document
 * @param {Array<string | number>} keys
 * @returns {Record<string, unknown> | unknown[] | undefined}
 */
function parentOf(document, keys) {
  /** @type {unknown} */
  let node = document;
  for (const key of keys.slice(0, -1)) {
    if (typeof key === "number" ? !Array.isArray(node) : !isRecord(node)) return undefined;
    node = typeof key === "number" ? /** @type {unknown[]} */ (node)[key] : /** @type {Record<string, unknown>} */ (node)[key];
  }
  if (Array.isArray(node) || isRecord(node)) return node;
  return undefined;
}

/**
 * @param {string} root
 * @returns {string}
 */
export function readRootVersion(root = ROOT) {
  const pkg = readJson(path.join(root, "package.json")).data;
  const version = isRecord(pkg) ? pkg.version : undefined;
  if (typeof version !== "string" || !SEMVER.test(version)) {
    throw new Error(`package.json has no valid semver "version" (found ${JSON.stringify(version)}).`);
  }
  return version;
}

/**
 * @param {string} root
 * @returns {VersionTarget[]}
 */
export function versionTargets(root = ROOT) {
  const config = readJson(path.join(root, "release-please-config.json")).data;
  const rootPackage = isRecord(config) && isRecord(config.packages) ? config.packages["."] : undefined;
  const extraFiles = isRecord(rootPackage) ? rootPackage["extra-files"] : undefined;
  if (!Array.isArray(extraFiles)) throw new Error('release-please-config.json has no packages["."]["extra-files"] list.');
  /** @type {VersionTarget[]} */
  const targets = extraFiles.map((entry) => {
    if (!isRecord(entry) || entry.type !== "json" || typeof entry.path !== "string" || typeof entry.jsonpath !== "string") {
      throw new Error(`Unsupported extra-files entry ${JSON.stringify(entry)}; use { "type": "json", "path", "jsonpath" }.`);
    }
    return { file: entry.path, jsonpath: entry.jsonpath };
  });
  return [...IMPLICIT_TARGETS, ...targets];
}

/** @typedef {{ data: unknown, indent: string, eol: string }} JsonFile */

/**
 * @param {string} file
 * @returns {JsonFile}
 */
function readJson(file) {
  const text = fs.readFileSync(file, "utf8");
  return {
    data: JSON.parse(text),
    indent: /^[{[]\r?\n([ \t]+)/.exec(text)?.[1] ?? "  ",
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
}

/**
 * Copy the root version into every target. With `check`, report the drift and write nothing.
 * @param {{ root?: string, check?: boolean }} [options]
 * @returns {{ version: string, drift: Drift[] }}
 */
export function syncVersions({ root = ROOT, check = false } = {}) {
  const version = readRootVersion(root);
  /** @type {Map<string, JsonFile>} */
  const files = new Map();
  /** @type {Drift[]} */
  const drift = [];
  for (const target of versionTargets(root)) {
    const absolute = path.join(root, target.file);
    const json = files.get(absolute) ?? readJson(absolute);
    files.set(absolute, json);
    const keys = parseJsonPath(target.jsonpath);
    const last = keys.at(-1);
    const parent = parentOf(json.data, keys);
    if (parent === undefined || last === undefined) throw new Error(`${target.file} has no field at ${target.jsonpath}.`);
    const found = Array.isArray(parent) ? parent[Number(last)] : parent[String(last)];
    if (found === version) continue;
    drift.push({ ...target, found, expected: version });
    if (Array.isArray(parent)) parent[Number(last)] = version;
    else parent[String(last)] = version;
  }
  if (!check) {
    const changed = new Set(drift.map((entry) => path.join(root, entry.file)));
    for (const [absolute, json] of files) {
      if (!changed.has(absolute)) continue;
      fs.writeFileSync(absolute, JSON.stringify(json.data, null, json.indent).replaceAll("\n", json.eol) + json.eol);
    }
  }
  return { version, drift };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const check = process.argv.includes("--check");
  try {
    const { version, drift } = syncVersions({ check });
    for (const entry of drift) {
      console.log(`${entry.file} ${entry.jsonpath}: ${JSON.stringify(entry.found)} -> "${entry.expected}"`);
    }
    if (check && drift.length > 0) {
      console.error(`${drift.length} version field(s) differ from package.json (${version}). Run "npm run version:sync".`);
      process.exit(1);
    }
    console.log(check ? `All version fields match ${version}.` : `Version ${version} written to ${drift.length} field(s).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
