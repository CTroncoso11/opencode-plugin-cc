// Review targets, prompts, the adversarial model and the review cache.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./fs.mjs";
import { snapshotWorktree } from "./git.mjs";
import { currentBranch, hasUncommittedChanges, mergeBase, resolveRev, stagedTree } from "./git-state.mjs";
import { getConfig } from "./config.mjs";
import { stateRoot } from "./state.mjs";
import { renderNativeReview } from "./render.mjs";
import { emptyUsage } from "./usage.mjs";
import { usageError } from "./errors.mjs";
import { pluginRoot } from "../../src/lib/plugin-paths.ts";

export const REVIEW_SCOPES = ["auto", "working-tree", "branch", "staged"];

const PROMPTS_DIR = path.join(pluginRoot(), "prompts");
const CACHE_LIMIT = 20;
const CACHE_VERSION = 1;
const LOCAL_BASES = ["main", "master"];

/**
 * @typedef {{ kind: "working-tree"|"staged"|"branch", label: string, commandText: string, base?: string, note?: string }} ReviewTarget
 */

/** @returns {ReviewTarget} */
const workingTree = (note) => ({ kind: "working-tree", label: "working tree changes", commandText: "", ...(note ? { note } : {}) });

/** @returns {ReviewTarget} */
const branchDiff = (base, note) => ({ kind: "branch", label: `branch diff against ${base}`, commandText: base, base, ...(note ? { note } : {}) });

/**
 * @param {{ vcsStatus: () => Promise<object[]> }} client
 * @param {string} workspace
 * @returns {Promise<boolean>}
 */
async function hasChanges(client, workspace) {
  if (await hasUncommittedChanges(workspace)) return true;
  return (await client.vcsStatus()).length > 0;
}

/**
 * A local main or master branch to diff against, unless one of them is the
 * current branch.
 * @param {string} workspace
 * @param {string|null} current
 * @returns {Promise<string|null>}
 */
async function localBase(workspace, current) {
  if (LOCAL_BASES.includes(current)) return null;
  for (const name of LOCAL_BASES) {
    if (await resolveRev(workspace, `refs/heads/${name}^{commit}`)) return name;
  }
  return null;
}

/**
 * Decide what a review looks at. When the server detects no base branch, a
 * local main or master branch is used. Without a usable base branch (none
 * found, or the current branch is the base itself) the review falls back to
 * the working tree and says so in `note`.
 * @param {{ vcsStatus: () => Promise<object[]>, vcsBase: () => Promise<{ name?: string }|null> }} client
 * @param {string} workspace
 * @param {{ scope?: string, base?: string }} options
 * @returns {Promise<ReviewTarget>}
 */
export async function resolveReviewTarget(client, workspace, { scope = "auto", base } = {}) {
  if (base) return branchDiff(base);
  if (scope === "staged") return { kind: "staged", label: "staged changes", commandText: "" };
  if (scope === "working-tree" || (scope === "auto" && await hasChanges(client, workspace))) return workingTree();
  const detected = await client.vcsBase().catch(() => null);
  const name = detected?.name;
  const current = await currentBranch(workspace);
  if (name && name !== current) return branchDiff(name);
  const local = name ? null : await localBase(workspace, current);
  if (local) return branchDiff(local, `OpenCode detected no base branch, so the review uses the local ${local} branch. Pass --base <ref> to pick another one.`);
  const why = name ? `the current branch is the base branch ${name}` : "no base branch was detected";
  return workingTree(`Fell back to working tree changes because ${why}. Pass --base <ref> to review a branch diff.`);
}

/**
 * Reject a --base that git cannot resolve before any job or session starts.
 * Outside a repository with commits git cannot tell, so the base is kept.
 * @param {string} workspace
 * @param {string|undefined} base
 */
export async function assertReviewBase(workspace, base) {
  if (!base || !await resolveRev(workspace, "HEAD^{commit}")) return;
  if (!await resolveRev(workspace, `${base}^{commit}`)) {
    throw usageError(`--base ${base} is not a branch, tag or commit in ${workspace}.`);
  }
}

/**
 * Whether the target has anything to review: the working tree or the staged
 * changes differ from HEAD, or HEAD has commits the base does not have.
 * @param {string} workspace
 * @param {ReviewTarget} target
 * @returns {Promise<boolean|null>} null when git cannot tell (no repository, no commit, unknown base)
 */
export async function targetHasChanges(workspace, target) {
  const headTree = await resolveRev(workspace, "HEAD^{tree}");
  if (!headTree) return null;
  if (target.kind === "branch") {
    const ancestor = await mergeBase(workspace, target.base, "HEAD");
    return ancestor ? (await resolveRev(workspace, `${ancestor}^{tree}`)) !== headTree : null;
  }
  const tree = target.kind === "staged" ? await stagedTree(workspace) : await snapshotWorktree(workspace);
  return tree ? tree !== headTree : null;
}

/**
 * @param {ReviewTarget} target
 * @returns {string}
 */
export function nothingToReview(target) {
  const hint = target.kind === "staged"
    ? "Stage changes with git add, or review the working tree with --scope working-tree."
    : target.kind === "branch"
      ? `HEAD has no commits that ${target.base} does not have. Pass --base <ref> to compare with another ref.`
      : "Make changes, or pass --base <ref> to review a branch diff.";
  return `Nothing to review: git shows no ${target.label}. No OpenCode session was started. ${hint}`;
}

/**
 * The built-in /review takes only a target. A focus or a staged-only review
 * needs the companion's own review prompt.
 * @param {ReviewTarget} target
 * @param {string|null} focus
 */
export function usesNativeReview(target, focus) {
  return !focus && target.kind !== "staged";
}

/** @param {ReviewTarget} target */
function gitCommands(target) {
  switch (target.kind) {
    case "staged":
      return ["- `git diff --cached --stat`", "- `git diff --cached`", "Review only the staged changes. Ignore unstaged and untracked files."];
    case "branch":
      return [`- \`git diff --stat ${target.base}...HEAD\``, `- \`git diff ${target.base}...HEAD\``];
    default:
      return ["- `git diff` for unstaged changes", "- `git diff --cached` for staged changes", "- `git status --short` to find untracked files; read them in full"];
  }
}

/**
 * @param {string} name - a file in prompts/
 * @param {Record<string, string>} values
 */
function fillTemplate(name, values) {
  const template = fs.readFileSync(path.join(PROMPTS_DIR, name), "utf8").replace(/\r\n/g, "\n");
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, () => value), template);
}

/**
 * @param {ReviewTarget} target
 * @param {string|null} focus
 */
function targetValues(target, focus) {
  return {
    TARGET: target.label,
    GIT_COMMANDS: gitCommands(target).join("\n"),
    FOCUS_BLOCK: focus ? `Focus the review on: ${focus}\nStill report any high-severity bug you see outside that focus.` : "",
  };
}

/**
 * @param {ReviewTarget} target
 * @param {string|null} focus
 * @returns {string}
 */
export function buildReviewPrompt(target, focus) {
  return fillTemplate("review-focus.md", targetValues(target, focus));
}

/**
 * @param {ReviewTarget} target
 * @param {string|null} focus
 * @param {string} firstReview
 * @returns {string}
 */
export function buildAdversarialPrompt(target, focus, firstReview) {
  return fillTemplate("adversarial-review.md", {
    ...targetValues(target, focus),
    FIRST_REVIEW: String(firstReview ?? "").trim() || "(The first review returned no output.)",
  });
}

/**
 * The model that challenges a review: the "adversarial" profile, else the
 * first escalate profile with a different model, else the review's own model.
 * @param {string} workspace
 * @param {string|undefined} primary
 * @returns {{ model: string|undefined, source: string }}
 */
export function adversarialModel(workspace, primary) {
  const { profiles, escalate } = getConfig(workspace);
  if (profiles.adversarial) return { model: profiles.adversarial, source: "profile adversarial" };
  const next = escalate.find((name) => profiles[name] && profiles[name] !== primary);
  if (next) return { model: profiles[next], source: `escalate profile ${next}` };
  return { model: primary, source: "same model as the review" };
}

/**
 * @param {string} text
 * @param {ReviewTarget} target
 * @param {{ focus?: string|null, adversarial?: { model: string|null, text?: string, error?: string }|null }} [extra]
 * @returns {string}
 */
export function renderReview(text, target, { focus, adversarial } = {}) {
  const label = [target.label, focus && `Focus: ${focus}`, target.note && `Note: ${target.note}`].filter(Boolean).join("\n");
  const review = renderNativeReview(text, { label });
  if (!adversarial) return review;
  if (adversarial.error) return [review.trimEnd(), "", `Adversarial Review: failed: ${adversarial.error}`, ""].join("\n");
  const body = String(adversarial.text ?? "").trim() || "The adversarial review returned no output.";
  return [review.trimEnd(), "", "## Adversarial Review", "", `Model: ${adversarial.model ?? "agent default"}`, "", body, ""].join("\n");
}

/**
 * Add two usage totals. An unknown side (null) leaves the other one.
 * @param {import("./usage.mjs").SessionUsage|null} a
 * @param {import("./usage.mjs").SessionUsage|null} b
 * @returns {import("./usage.mjs").SessionUsage|null}
 */
export function addUsage(a, b) {
  if (!a || !b) return a ?? b ?? null;
  const total = emptyUsage();
  for (const key of Object.keys(total.tokens)) total.tokens[key] = (a.tokens?.[key] ?? 0) + (b.tokens?.[key] ?? 0);
  total.costUSD = (a.costUSD ?? 0) + (b.costUSD ?? 0);
  total.steps = (a.steps ?? 0) + (b.steps ?? 0);
  const prompt = total.tokens.input + total.tokens.cacheRead + total.tokens.cacheWrite;
  total.cacheHitRatio = prompt > 0 ? total.tokens.cacheRead / prompt : null;
  return total;
}

/**
 * The content a review target covers, as git object ids.
 * @param {string} workspace
 * @param {ReviewTarget} target
 * @returns {Promise<string|null>}
 */
async function targetContent(workspace, target) {
  if (target.kind === "staged") return stagedTree(workspace);
  if (target.kind === "branch") return resolveRev(workspace, `${target.base}^{commit}`);
  return snapshotWorktree(workspace);
}

/**
 * A key for the review cache: the same changes, target, model, focus and
 * adversarial model give the same key. Null when git cannot describe the
 * changes (no repository, no commit, unknown base).
 * @param {string} workspace
 * @param {ReviewTarget} target
 * @param {{ model: string|null, focus: string|null, adversarial: string|false }} parts
 * @returns {Promise<string|null>}
 */
export async function reviewCacheKey(workspace, target, parts) {
  const head = await resolveRev(workspace, "HEAD");
  const content = head ? await targetContent(workspace, target) : null;
  if (!content) return null;
  const material = JSON.stringify({ v: CACHE_VERSION, head, content, kind: target.kind, commandText: target.commandText, ...parts });
  return crypto.createHash("sha256").update(material).digest("hex").slice(0, 32);
}

/** @param {string} workspace */
function cacheDir(workspace) {
  return path.join(stateRoot(workspace), "review-cache");
}

/** @param {string} key */
function cacheName(key) {
  if (!/^[0-9a-f]+$/.test(key)) throw new TypeError(`Invalid review cache key "${key}".`);
  return `${key}.json`;
}

/**
 * @param {string} workspace
 * @param {string} key
 * @returns {{ jobId: string, createdAt: string, model: string|null, agent: string|null, rendered: string, summary: string, usage: object|null }|null}
 */
export function readReviewCache(workspace, key) {
  const entry = readJson(path.join(cacheDir(workspace), cacheName(key)));
  return entry?.version === CACHE_VERSION && typeof entry.rendered === "string" ? entry : null;
}

/**
 * @param {string} file
 * @returns {number|null} the modification time, or null when the file is gone
 */
function mtimeOrNull(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Save a finished review and keep only the newest entries. Best effort: a
 * failure (another review pruning at the same time, a full disk) only means
 * the review is not cached.
 * @param {string} workspace
 * @param {string} key
 * @param {{ jobId: string, model: string|null, agent: string|null, rendered: string, summary: string, usage: object|null }} entry
 * @returns {string|null} null when saved, else why it was not
 */
export function writeReviewCache(workspace, key, entry) {
  try {
    const dir = cacheDir(workspace);
    writeJson(path.join(dir, cacheName(key)), { version: CACHE_VERSION, createdAt: new Date().toISOString(), ...entry });
    const files = fs.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, mtime: mtimeOrNull(path.join(dir, name)) }))
      .filter((file) => file.mtime !== null)
      .sort((a, b) => b.mtime - a.mtime);
    for (const { name } of files.slice(CACHE_LIMIT)) fs.rmSync(path.join(dir, name), { force: true });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
