// Review targets, prompts, the adversarial model and the review cache.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { snapshotWorktree } from "../../scripts/lib/git.mjs";
import { currentBranch, hasUncommittedChanges, mergeBase, resolveRev, stagedTree } from "../../scripts/lib/git-state.mjs";
import { emptyUsage } from "../../scripts/lib/usage.mjs";
import type {
  AdversarialResult, AdversaryChoice, ReviewCacheEntry, ReviewCacheParts, ReviewTarget,
} from "../core/domain/review.ts";
import type { Usage } from "../core/domain/usage.ts";
import type { OptionSchema } from "./args.ts";
import { getConfig } from "./config.ts";
import { errorCode, messageOf, usageError } from "./errors.ts";
import { readJson, writeJson } from "./fs.ts";
import { isRecord } from "./json.ts";
import { fillTemplate } from "./prompt-template.ts";
import { renderNativeReview } from "./render.ts";
import { stateRoot } from "./state.ts";

export type { ReviewTarget };

export const REVIEW_SCOPES: ReadonlyArray<string> = ["auto", "working-tree", "branch", "staged"];

/** The base options of `review`; the packs add theirs with extendOptions. */
export const REVIEW_SCHEMA: OptionSchema = {
  valueOptions: ["base", "scope", "model", "prompt-file", "focus"],
  booleanOptions: ["wait", "background", "adversarial", "no-cache"],
};

const CACHE_LIMIT = 20;
const CACHE_VERSION = 1;
const LOCAL_BASES: ReadonlyArray<string> = ["main", "master"];

/** The server calls a review target needs. */
export interface ReviewClient {
  readonly vcsStatus: () => Promise<ReadonlyArray<unknown>>;
  readonly vcsBase: () => Promise<{ readonly name?: string | undefined } | null | undefined>;
}

const workingTree = (note?: string): ReviewTarget =>
  ({ kind: "working-tree", label: "working tree changes", commandText: "", ...(note ? { note } : {}) });

const branchDiff = (base: string, note?: string): ReviewTarget =>
  ({ kind: "branch", label: `branch diff against ${base}`, commandText: base, base, ...(note ? { note } : {}) });

async function hasChanges(client: ReviewClient, workspace: string): Promise<boolean> {
  if (await hasUncommittedChanges(workspace)) return true;
  return (await client.vcsStatus()).length > 0;
}

/** A local main or master branch to diff against, unless one of them is the current branch. */
async function localBase(workspace: string, current: string | null): Promise<string | null> {
  if (current !== null && LOCAL_BASES.includes(current)) return null;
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
 */
export async function resolveReviewTarget(
  client: ReviewClient,
  workspace: string,
  { scope = "auto", base }: { readonly scope?: string | undefined; readonly base?: string | undefined } = {},
): Promise<ReviewTarget> {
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
 */
export async function assertReviewBase(workspace: string, base: string | undefined): Promise<void> {
  if (!base || !await resolveRev(workspace, "HEAD^{commit}")) return;
  if (!await resolveRev(workspace, `${base}^{commit}`)) {
    throw usageError(`--base ${base} is not a branch, tag or commit in ${workspace}.`);
  }
}

/**
 * Whether the target has anything to review: the working tree or the staged
 * changes differ from HEAD, or HEAD has commits the base does not have. Null
 * when git cannot tell (no repository, no commit, unknown base).
 */
export async function targetHasChanges(workspace: string, target: ReviewTarget): Promise<boolean | null> {
  const headTree = await resolveRev(workspace, "HEAD^{tree}");
  if (!headTree) return null;
  if (target.kind === "branch") {
    const ancestor = await mergeBase(workspace, target.base, "HEAD");
    return ancestor ? (await resolveRev(workspace, `${ancestor}^{tree}`)) !== headTree : null;
  }
  const tree = target.kind === "staged" ? await stagedTree(workspace) : await snapshotWorktree(workspace);
  return tree ? tree !== headTree : null;
}

export function nothingToReview(target: ReviewTarget): string {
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
 */
export function usesNativeReview(target: ReviewTarget, focus: string | null): boolean {
  return !focus && target.kind !== "staged";
}

function gitCommands(target: ReviewTarget): string[] {
  switch (target.kind) {
    case "staged":
      return ["- `git diff --cached --stat`", "- `git diff --cached`", "Review only the staged changes. Ignore unstaged and untracked files."];
    case "branch":
      return [`- \`git diff --stat ${target.base}...HEAD\``, `- \`git diff ${target.base}...HEAD\``];
    default:
      return ["- `git diff` for unstaged changes", "- `git diff --cached` for staged changes", "- `git status --short` to find untracked files; read them in full"];
  }
}

function targetValues(target: ReviewTarget, focus: string | null): Record<string, string> {
  return {
    TARGET: target.label,
    GIT_COMMANDS: gitCommands(target).join("\n"),
    FOCUS_BLOCK: focus ? `Focus the review on: ${focus}\nStill report any high-severity bug you see outside that focus.` : "",
  };
}

export function buildReviewPrompt(target: ReviewTarget, focus: string | null): string {
  return fillTemplate("review-focus.md", targetValues(target, focus));
}

export function buildAdversarialPrompt(target: ReviewTarget, focus: string | null, firstReview: string | null | undefined): string {
  return fillTemplate("adversarial-review.md", {
    ...targetValues(target, focus),
    FIRST_REVIEW: String(firstReview ?? "").trim() || "(The first review returned no output.)",
  });
}

/**
 * The model that challenges a review: the "adversarial" profile, else the
 * first escalate profile with a different model, else the review's own model.
 */
export function adversarialModel(workspace: string, primary: string | undefined): AdversaryChoice {
  const { profiles, escalate } = getConfig(workspace);
  const adversarial = profiles["adversarial"];
  if (adversarial) return { model: adversarial, source: "profile adversarial" };
  const next = escalate.find((name) => profiles[name] && profiles[name] !== primary);
  if (next) return { model: profiles[next], source: `escalate profile ${next}` };
  return { model: primary, source: "same model as the review" };
}

export interface RenderReviewExtra {
  readonly focus?: string | null | undefined;
  readonly adversarial?: AdversarialResult | null | undefined;
}

export function renderReview(text: string | null | undefined, target: ReviewTarget, { focus, adversarial }: RenderReviewExtra = {}): string {
  const label = [target.label, focus && `Focus: ${focus}`, target.note && `Note: ${target.note}`].filter(Boolean).join("\n");
  const review = renderNativeReview(text, { label });
  if (!adversarial) return review;
  if (adversarial.error) return [review.trimEnd(), "", `Adversarial Review: failed: ${adversarial.error}`, ""].join("\n");
  const body = String(adversarial.text ?? "").trim() || "The adversarial review returned no output.";
  return [review.trimEnd(), "", "## Adversarial Review", "", `Model: ${adversarial.model ?? "agent default"}`, "", body, ""].join("\n");
}

/** Add two usage totals. An unknown side (null) leaves the other one. */
export function addUsage(a: Usage | null, b: Usage | null): Usage | null {
  if (!a || !b) return a ?? b ?? null;
  const total = emptyUsage();
  const keys = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;
  for (const key of keys) total.tokens[key] = a.tokens[key] + b.tokens[key];
  total.costUSD = a.costUSD + b.costUSD;
  total.steps = a.steps + b.steps;
  const prompt = total.tokens.input + total.tokens.cacheRead + total.tokens.cacheWrite;
  total.cacheHitRatio = prompt > 0 ? total.tokens.cacheRead / prompt : null;
  return total;
}

/** The content a review target covers, as git object ids. */
function targetContent(workspace: string, target: ReviewTarget): Promise<string | null> {
  if (target.kind === "staged") return stagedTree(workspace);
  if (target.kind === "branch") return resolveRev(workspace, `${target.base}^{commit}`);
  return snapshotWorktree(workspace);
}

/**
 * A key for the review cache: the same changes, target, model, focus and
 * adversarial model give the same key. Null when git cannot describe the
 * changes (no repository, no commit, unknown base).
 */
export async function reviewCacheKey(workspace: string, target: ReviewTarget, parts: ReviewCacheParts): Promise<string | null> {
  const head = await resolveRev(workspace, "HEAD");
  const content = head ? await targetContent(workspace, target) : null;
  if (!content) return null;
  const material = JSON.stringify({ v: CACHE_VERSION, head, content, kind: target.kind, commandText: target.commandText, ...parts });
  return crypto.createHash("sha256").update(material).digest("hex").slice(0, 32);
}

const cacheDir = (workspace: string): string => path.join(stateRoot(workspace), "review-cache");

function cacheName(key: string): string {
  if (!/^[0-9a-f]+$/.test(key)) throw new TypeError(`Invalid review cache key "${key}".`);
  return `${key}.json`;
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

function usageOrNull(value: unknown): Usage | null {
  if (!isRecord(value) || !isRecord(value["tokens"])) return null;
  const { tokens, costUSD, steps, cacheHitRatio } = value;
  const count = (key: string): number => {
    const value = tokens[key];
    return typeof value === "number" ? value : 0;
  };
  if (typeof costUSD !== "number" || typeof steps !== "number") return null;
  return {
    tokens: { input: count("input"), output: count("output"), reasoning: count("reasoning"), cacheRead: count("cacheRead"), cacheWrite: count("cacheWrite") },
    costUSD,
    steps,
    cacheHitRatio: typeof cacheHitRatio === "number" ? cacheHitRatio : null,
  };
}

export function readReviewCache(workspace: string, key: string): ReviewCacheEntry | null {
  const entry = readJson(path.join(cacheDir(workspace), cacheName(key)));
  if (!isRecord(entry) || entry["version"] !== CACHE_VERSION || typeof entry["rendered"] !== "string") return null;
  return {
    jobId: String(entry["jobId"] ?? ""),
    createdAt: String(entry["createdAt"] ?? ""),
    model: textOrNull(entry["model"]),
    agent: textOrNull(entry["agent"]),
    rendered: entry["rendered"],
    summary: String(entry["summary"] ?? ""),
    usage: usageOrNull(entry["usage"]),
  };
}

/** The modification time, or null when the file is gone. */
function mtimeOrNull(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw err;
  }
}

/**
 * Save a finished review and keep only the newest entries. Best effort: a
 * failure (another review pruning at the same time, a full disk) only means
 * the review is not cached. Returns null when saved, else why it was not.
 */
export function writeReviewCache(
  workspace: string,
  key: string,
  entry: Omit<ReviewCacheEntry, "createdAt">,
  createdAt: string = new Date().toISOString(),
): string | null {
  try {
    const dir = cacheDir(workspace);
    writeJson(path.join(dir, cacheName(key)), { version: CACHE_VERSION, createdAt, ...entry });
    const files = fs.readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        const mtime = mtimeOrNull(path.join(dir, name));
        return mtime === null ? [] : [{ name, mtime }];
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const { name } of files.slice(CACHE_LIMIT)) fs.rmSync(path.join(dir, name), { force: true });
    return null;
  } catch (err) {
    return messageOf(err);
  }
}
