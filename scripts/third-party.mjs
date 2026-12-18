// @ts-check
// Third-party packages that the bundles in dist/ carry, and their license notices.
// The source maps list every bundled file, so they are the record of what ships.

import fs from "node:fs";
import path from "node:path";
import { isRecord } from "./version.mjs";

export const LICENSES_FILE = "THIRD_PARTY_LICENSES.txt";

/** License texts for packages that publish none, by repository ("host/owner/repo"). */
const FALLBACK_DIR = path.join(import.meta.dirname, "licenses");
const LICENSE_FILE = /^(?:licen[cs]e|copying)(?:[.-].*)?$/i;
const RULE = "-".repeat(72);

/**
 * @param {string} dir
 * @returns {string[]} files under dir, relative to it, POSIX separators
 */
export function listFiles(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

/**
 * Bundled packages, read from the source maps in `dist` and its chunks.
 * @param {string} dist
 * @returns {Map<string, string>} package name -> package folder as the maps name it
 */
export function bundledPackages(dist) {
  /** @type {Map<string, string>} */
  const packages = new Map();
  for (const name of listFiles(dist).filter((file) => file.endsWith(".map"))) {
    const map = JSON.parse(fs.readFileSync(path.join(dist, name), "utf8"));
    const sources = isRecord(map) && Array.isArray(map.sources) ? map.sources : [];
    for (const source of sources) {
      if (typeof source !== "string") continue;
      // Bun writes the sources of chunks/ maps relative to dist, like the entry maps.
      const absolute = path.resolve(dist, source).split(path.sep).join("/");
      const match = /^(.*\/node_modules\/)((?:@[^/]+\/)?[^/]+)\//.exec(absolute);
      if (match?.[1] && match[2]) packages.set(match[2], match[1] + match[2]);
    }
  }
  return new Map([...packages].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * @param {unknown} repository package.json "repository"
 * @returns {string | undefined} "host/owner/repo"
 */
function repositoryKey(repository) {
  const url = typeof repository === "string" ? repository : isRecord(repository) && typeof repository.url === "string" ? repository.url : "";
  const match = /(github\.com|gitlab\.com)[/:]([^/]+)\/([^/#]+?)(?:\.git)?(?:[/#].*)?$/.exec(url);
  return match ? `${match[1]}/${match[2]}/${match[3]}` : undefined;
}

/**
 * @param {string} folder
 * @param {string | undefined} repository
 * @returns {string | undefined}
 */
function licenseText(folder, repository) {
  const own = fs.readdirSync(folder).find((file) => LICENSE_FILE.test(file));
  if (own) return fs.readFileSync(path.join(folder, own), "utf8");
  const fallback = repository && path.join(FALLBACK_DIR, `${repository.replaceAll("/", "-")}.txt`);
  return fallback && fs.existsSync(fallback) ? fs.readFileSync(fallback, "utf8") : undefined;
}

/**
 * Write dist/THIRD_PARTY_LICENSES.txt for the packages bundled in `dist`.
 * @param {string} dist
 * @returns {string[]} packages with no license text, which must not ship
 */
export function writeThirdPartyLicenses(dist) {
  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const sections = [];
  for (const [name, folder] of bundledPackages(dist)) {
    const pkg = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
    const version = isRecord(pkg) && typeof pkg.version === "string" ? pkg.version : "unknown";
    const license = isRecord(pkg) && typeof pkg.license === "string" ? pkg.license : "unknown";
    const repository = repositoryKey(isRecord(pkg) ? pkg.repository : undefined);
    const text = licenseText(folder, repository);
    if (!text) {
      missing.push(`${name}@${version}`);
      continue;
    }
    sections.push([RULE, `Package: ${name}@${version}`, `License: ${license}`, ...(repository ? [`Repository: https://${repository}`] : []), RULE, "", text.trim(), ""].join("\n"));
  }
  const header = "The files in this folder and in chunks/ (*.mjs and their *.mjs.map source maps)\ninclude the following third-party software, under the licenses below.\n";
  fs.writeFileSync(path.join(dist, LICENSES_FILE), [header, ...sections].join("\n"));
  return missing;
}

/**
 * Bundled packages that dist/THIRD_PARTY_LICENSES.txt does not cover.
 * @param {string} dist
 * @returns {string[]}
 */
export function unlicensedPackages(dist) {
  const file = path.join(dist, LICENSES_FILE);
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  return [...bundledPackages(dist).keys()].filter((name) => !text.includes(`\nPackage: ${name}@`));
}
