// Edit permission rules for task sessions: --allow-path limits edits to some
// paths, protected paths are denied unless --allow-protected.
//
// OpenCode matches an edit's resource (a path relative to the project root,
// with "/" separators) against each rule; the last matching rule wins. "*"
// matches any text, "/" included, and "?" matches one character.

import fs from "node:fs";
import path from "node:path";
import { usageError } from "./errors.mjs";

/** @typedef {{ action: string, resource: string, effect: "allow"|"deny"|"ask" }} PermissionRule */

export const DEFAULT_PROTECTED_PATHS = Object.freeze([
  ".env*",
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "deno.lock", "Cargo.lock", "Gemfile.lock", "composer.lock", "poetry.lock", "Pipfile.lock", "uv.lock",
  "go.sum", "pubspec.lock", "packages.lock.json", "flake.lock", "Podfile.lock", "mix.lock",
  "Package.resolved", "gradle.lockfile",
  "migrations/", "**/db/migrate/",
]);

/**
 * Whether `value` matches an OpenCode wildcard pattern.
 * @param {string} pattern
 * @param {string} value
 * @returns {boolean}
 */
export function wildcardMatch(pattern, value) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "s").test(value);
}

/**
 * A path or glob given by the user, as a workspace-relative path with "/"
 * separators. Rejects paths outside the workspace. A name without "/" that
 * was given as "./name" or as an absolute path keeps a "./" prefix, which
 * anchors it at the workspace root.
 * @param {string} raw
 * @param {string} [workspace] - turns absolute paths into relative ones
 * @returns {string}
 */
export function normalizePathGlob(raw, workspace) {
  let value = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!value) throw usageError("A path rule cannot be empty.");
  let anchored = value.startsWith("./");
  if (workspace && path.isAbsolute(value)) {
    anchored = true;
    const relative = path.relative(workspace, value).replace(/\\/g, "/");
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw usageError(`Path rule "${raw}" is outside the workspace ${workspace}.`);
    }
    value = relative + (value.endsWith("/") ? "/" : "");
  } else if (/^(?:[A-Za-z]:)?\//.test(value)) {
    throw usageError(`Path rule "${raw}" must be relative to the workspace.`);
  }
  value = value.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/");
  if (value.split("/").includes("..")) throw usageError(`Path rule "${raw}" must not contain "..".`);
  if (!value) return "*";
  return anchored && !value.replace(/\/+$/, "").includes("/") ? `./${value}` : value;
}

/**
 * Expand a glob into OpenCode wildcard resources. A pattern without "/"
 * matches at any depth (like .gitignore) unless it starts with "./"; a
 * pattern that ends with "/", or names a folder, covers everything under it;
 * "**\/" means zero or more folders. "*" also matches "/".
 * @param {string} glob - a normalized glob
 * @param {string} [root] - the folder that relative names are checked in
 * @returns {string[]}
 */
export function expandPathGlob(glob, root) {
  const anchored = glob.startsWith("./");
  let value = anchored ? glob.slice(2) : glob;
  const isDir = value.endsWith("/") || (root && !/[*?]/.test(value) && isDirectory(path.join(root, value)));
  value = value.replace(/\/+$/, "");
  if (value === "" || value === "**") return ["*"];
  if (isDir) value = `${value}/*`;
  value = value.replace(/\/\*\*$/, "/*");
  let variants = [value];
  while (variants.some((v) => v.includes("**/"))) {
    variants = variants.flatMap((v) => {
      const i = v.indexOf("**/");
      return i === -1 ? [v] : [v.slice(0, i) + v.slice(i + 3), `${v.slice(0, i)}*/${v.slice(i + 3)}`];
    });
  }
  variants = variants.map((v) => v.replace(/\*{2,}/g, "*")).map((v) => v || "*");
  const anyDepth = !anchored && !glob.replace(/\/+$/, "").includes("/") && !glob.startsWith("**/");
  if (anyDepth) variants = variants.flatMap((v) => (v.startsWith("*") ? [v] : [v, `*/${v}`]));
  return [...new Set(variants)];
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The protected globs for a workspace: the defaults plus `protectedPaths`
 * from the settings. An entry "!glob" removes a default.
 * @param {string[]} [configured]
 * @returns {string[]}
 */
export function protectedGlobs(configured = []) {
  const removed = new Set(configured.filter((g) => g.startsWith("!")).map((g) => g.slice(1).trim()));
  const added = configured.filter((g) => !g.startsWith("!"));
  return [...new Set([...DEFAULT_PROTECTED_PATHS.filter((g) => !removed.has(g)), ...added])];
}

/**
 * The session rules for one task run. `scope` limits edits to the allowed
 * paths; `guard` denies the protected paths.
 * @param {{ allowPaths?: string[], protectedPaths?: string[], allowProtected?: boolean, workspace?: string, root?: string }} input
 * @returns {{ allow: string[], protected: string[], allowProtected: boolean, scope: PermissionRule[], guard: PermissionRule[], rules: PermissionRule[] }}
 */
export function editRulesFor({ allowPaths = [], protectedPaths = [], allowProtected = false, workspace, root = workspace }) {
  const allow = allowPaths.map((g) => normalizePathGlob(g, workspace));
  const guarded = protectedGlobs(protectedPaths).map((g) => normalizePathGlob(g));
  const rule = (resource, effect) => ({ action: "edit", resource, effect });
  const scope = allow.length > 0
    ? dedupeRules([rule("*", "deny"), ...allow.flatMap((g) => expandPathGlob(g, root).map((r) => rule(r, "allow")))])
    : [];
  const guard = allowProtected ? [] : dedupeRules(guarded.flatMap((g) => expandPathGlob(g).map((r) => rule(r, "deny"))));
  return { allow, protected: guarded, allowProtected, scope, guard, rules: [...scope, ...guard] };
}

/**
 * Keep the last copy of each rule, as OpenCode's last-match-wins order needs.
 * @param {PermissionRule[]} rules
 * @returns {PermissionRule[]}
 */
function dedupeRules(rules) {
  const key = (r) => `${r.action}\0${r.resource}\0${r.effect}`;
  const last = new Map(rules.map((r, i) => [key(r), i]));
  return rules.filter((r, i) => last.get(key(r)) === i);
}

/**
 * Whether the rules let a file be edited (last match wins; no match allows).
 * @param {string} file - workspace-relative
 * @param {PermissionRule[]} rules
 * @returns {boolean}
 */
export function editAllowed(file, rules) {
  const target = file.replace(/\\/g, "/");
  const match = rules.findLast((r) => r.action === "edit" && wildcardMatch(r.resource, target));
  return !match || match.effect !== "deny";
}

/**
 * Session rules with an earlier run's rules replaced by this run's. The scope
 * goes first, so deny rules the session already had still win over it; the
 * guard goes last, so nothing the session had can lift it.
 * @param {PermissionRule[]} current
 * @param {PermissionRule[]} previous - the rules an earlier run of the session added
 * @param {{ scope: PermissionRule[], guard: PermissionRule[] }} next
 * @returns {PermissionRule[]}
 */
export function replaceRules(current, previous, { scope, guard }) {
  const same = (a) => (b) => a.action === b.action && a.resource === b.resource && a.effect === b.effect;
  const ours = [...previous, ...scope, ...guard];
  return [...scope, ...current.filter((rule) => !ours.some(same(rule))), ...guard];
}
