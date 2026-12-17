// Review targets, prompts, the adversarial model and the review cache.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./fs.mjs";
import { snapshotWorktree } from "./git.mjs";
import { currentBranch, hasUncommittedChanges, resolveRev, stagedTree } from "./git-state.mjs";
import { getConfig } from "./config.mjs";
import { stateRoot } from "./state.mjs";
import { renderNativeReview } from "./render.mjs";
import { emptyUsage } from "./usage.mjs";

export const REVIEW_SCOPES = ["auto", "working-tree", "branch", "staged"];

const PROMPTS_DIR = path.resolve(import.meta.dirname, "../../prompts");
const CACHE_LIMIT = 20;
const CACHE_VERSION = 1;

/**
 * @typedef {{ kind: "working-tree"|"staged"|"branch", label: string, commandText: string, base?: string, note?: string }} ReviewTarget
 */

/** @returns {ReviewTarget} */
const workingTree = (note) => ({ kind: "working-tree", label: "working tree changes", commandText: "", ...(note ? { note } : {}) });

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
 * Decide what a review looks at. Without a usable base branch (none detected,
 * or the current branch is the base itself) the review falls back to the
 * working tree and says so in `note`.
 * @param {{ vcsStatus: () => Promise<object[]>, vcsBase: () => Promise<{ name?: string }|null> }} client
 * @param {string} workspace
 * @param {{ scope?: string, base?: string }} options
 * @returns {Promise<ReviewTarget>}
 */
export async function resolveReviewTarget(client, workspace, { scope = "auto", base } = {}) {
  if (base) return { kind: "branch", label: `branch diff against ${base}`, commandText: base, base };
  if (scope === "staged") return { kind: "staged", label: "staged changes", commandText: "" };
  if (scope === "working-tree" || (scope === "auto" && await hasChanges(client, workspace))) return workingTree();
  const detected = await client.vcsBase().catch(() => null);
  const name = detected?.name;
  if (!name || name === await currentBranch(workspace)) {
    const why = name ? `the current branch is the base branch ${name}` : "no base branch was detected";
    return workingTree(`Fell back to working tree changes because ${why}. Pass --base <ref> to review a branch diff.`);
  }
  return { kind: "branch", label: `branch diff against ${name}`, commandText: name, base: name };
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
  const template = fs.readFileSync(path.join(PROMPTS_DIR, name), "utf8");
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
 * @param {{ focus?: string|null, adversarial?: { model: string|null, text: string }|null }} [extra]
 * @returns {string}
 */
export function renderReview(text, target, { focus, adversarial } = {}) {
  const label = [target.label, focus && `Focus: ${focus}`, target.note && `Note: ${target.note}`].filter(Boolean).join("\n");
  const review = renderNativeReview(text, { label });
  if (!adversarial) return review;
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
 * Save a finished review and keep only the newest entries.
 * @param {string} workspace
 * @param {string} key
 * @param {{ jobId: string, model: string|null, agent: string|null, rendered: string, summary: string, usage: object|null }} entry
 */
export function writeReviewCache(workspace, key, entry) {
  const dir = cacheDir(workspace);
  writeJson(path.join(dir, cacheName(key)), { version: CACHE_VERSION, createdAt: new Date().toISOString(), ...entry });
  const files = fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const { name } of files.slice(CACHE_LIMIT)) fs.rmSync(path.join(dir, name), { force: true });
}
