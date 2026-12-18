// Edit permission rules for task sessions: --allow-path limits edits to some
// paths, protected paths are denied unless --allow-protected.
//
// OpenCode matches an edit's resource (a path relative to the project root,
// with "/" separators) against each rule; the last matching rule wins. "*"
// matches any text, "/" included, and "?" matches one character.

import fs from "node:fs";
import path from "node:path";
import { usageError } from "./errors.ts";
import { isRecord } from "./json.ts";

export type RuleEffect = "allow" | "deny" | "ask";

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: RuleEffect;
}

const EFFECTS: ReadonlyArray<string> = ["allow", "deny", "ask"];

export function isPermissionRule(value: unknown): value is PermissionRule {
  return isRecord(value) && typeof value["action"] === "string" && typeof value["resource"] === "string"
    && typeof value["effect"] === "string" && EFFECTS.includes(value["effect"]);
}

/** The permission rules of a stored value (`job.editRules.rules`); anything else is left out. */
export function permissionRules(value: unknown): PermissionRule[] {
  return Array.isArray(value) ? value.filter(isPermissionRule) : [];
}

export const DEFAULT_PROTECTED_PATHS: ReadonlyArray<string> = Object.freeze([
  ".env*", ".npmrc", "*.pem", "*.key", "id_rsa*", "id_ed25519*",
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "deno.lock", "Cargo.lock", "Gemfile.lock", "composer.lock", "poetry.lock", "Pipfile.lock", "uv.lock",
  "go.sum", "pubspec.lock", "packages.lock.json", "flake.lock", "Podfile.lock", "mix.lock",
  "Package.resolved", "gradle.lockfile",
  "migrations/", "**/db/migrate/",
]);

/** Whether `value` matches an OpenCode wildcard pattern. */
export function wildcardMatch(pattern: string, value: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "s").test(value);
}

/**
 * A path or glob given by the user, as a workspace-relative path with "/"
 * separators. Rejects paths outside the workspace. A name without "/" that
 * was given as "./name" or as an absolute path keeps a "./" prefix, which
 * anchors it at the workspace root. `workspace` turns absolute paths into
 * relative ones.
 */
export function normalizePathGlob(raw: string, workspace?: string): string {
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

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Expand a normalized glob into OpenCode wildcard resources. A pattern
 * without "/" matches at any depth (like .gitignore) unless it starts with
 * "./"; a pattern that ends with "/", or names a folder under `root`, covers
 * everything under it; "**\/" means zero or more folders. "*" also matches "/".
 */
export function expandPathGlob(glob: string, root?: string): string[] {
  const anchored = glob.startsWith("./");
  let value = anchored ? glob.slice(2) : glob;
  const isDir = value.endsWith("/") || (root !== undefined && !/[*?]/.test(value) && isDirectory(path.join(root, value)));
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

/**
 * The protected globs for a workspace: the defaults plus `protectedPaths`
 * from the settings. An entry "!glob" removes a default.
 */
export function protectedGlobs(configured: ReadonlyArray<string> = []): string[] {
  const removed = new Set(configured.filter((g) => g.startsWith("!")).map((g) => g.slice(1).trim()));
  const added = configured.filter((g) => !g.startsWith("!"));
  return [...new Set([...DEFAULT_PROTECTED_PATHS.filter((g) => !removed.has(g)), ...added])];
}

export interface EditRulesInput {
  readonly allowPaths?: ReadonlyArray<string>;
  readonly protectedPaths?: ReadonlyArray<string>;
  readonly allowProtected?: boolean;
  readonly workspace?: string | undefined;
  readonly root?: string | undefined;
}

/** The session rules of a run: `scope` limits edits to the allowed paths; `guard` denies the protected paths. */
export interface SessionRules {
  readonly scope: PermissionRule[];
  readonly guard: PermissionRule[];
}

export interface EditRules extends SessionRules {
  readonly allow: string[];
  readonly protected: string[];
  readonly allowProtected: boolean;
  readonly rules: PermissionRule[];
}

const ruleKey = (rule: PermissionRule) => `${rule.action}\0${rule.resource}\0${rule.effect}`;

/** Keep the last copy of each rule, as OpenCode's last-match-wins order needs. */
function dedupeRules(rules: ReadonlyArray<PermissionRule>): PermissionRule[] {
  const last = new Map(rules.map((rule, i) => [ruleKey(rule), i]));
  return rules.filter((rule, i) => last.get(ruleKey(rule)) === i);
}

/** The session rules for one task run. */
export function editRulesFor({ allowPaths = [], protectedPaths = [], allowProtected = false, workspace, root = workspace }: EditRulesInput): EditRules {
  const allow = allowPaths.map((g) => normalizePathGlob(g, workspace));
  const guarded = protectedGlobs(protectedPaths).map((g) => normalizePathGlob(g));
  const rule = (resource: string, effect: RuleEffect): PermissionRule => ({ action: "edit", resource, effect });
  const scope = allow.length > 0
    ? dedupeRules([rule("*", "deny"), ...allow.flatMap((g) => expandPathGlob(g, root).map((r) => rule(r, "allow")))])
    : [];
  const guard = allowProtected ? [] : dedupeRules(guarded.flatMap((g) => expandPathGlob(g).map((r) => rule(r, "deny"))));
  return { allow, protected: guarded, allowProtected, scope, guard, rules: [...scope, ...guard] };
}

/** Whether the rules let a workspace-relative file be edited (last match wins; no match allows). */
export function editAllowed(file: string, rules: ReadonlyArray<PermissionRule>): boolean {
  const target = file.replace(/\\/g, "/");
  const match = rules.findLast((r) => r.action === "edit" && wildcardMatch(r.resource, target));
  return !match || match.effect !== "deny";
}

/**
 * Session rules with an earlier run's rules (`previous`) replaced by this
 * run's. The scope goes first, so deny rules the session already had still
 * win over it; the guard goes last, so nothing the session had can lift it.
 */
export function replaceRules<R extends PermissionRule>(current: ReadonlyArray<R>, previous: ReadonlyArray<PermissionRule>, { scope, guard }: SessionRules): Array<R | PermissionRule> {
  const ours = [...previous, ...scope, ...guard].map(ruleKey);
  return [...scope, ...current.filter((rule) => !ours.includes(ruleKey(rule))), ...guard];
}
