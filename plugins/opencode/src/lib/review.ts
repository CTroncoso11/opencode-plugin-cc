// Review targets, prompts, the adversarial model and the review cache.

import { jobLabels } from "./job-labels.ts";
import fs from "node:fs";
import path from "node:path";
import type {
  AdversarialResult, AdversaryChoice, ReviewCacheEntry, ReviewCacheParts, ReviewTarget,
} from "../core/domain/review.ts";
import { usageOrNull, type Usage } from "../core/domain/usage.ts";
import { verdictRecordOf } from "../core/domain/verdict.ts";
import type { OptionSchema } from "./args.ts";
import { getConfig } from "./config.ts";
import { errorCode, messageOf, usageError } from "./errors.ts";
import { readJson, writeJson } from "./fs.ts";
import { isRecord, stringField } from "./json.ts";
import { fillTemplate } from "./prompt-template.ts";
import { renderNativeReview } from "./render.ts";
import { stateRoot } from "./state.ts";

export type { ReviewTarget };

export const REVIEW_SCOPES: ReadonlyArray<string> = ["auto", "working-tree", "branch", "staged"];

/** The base options of `review`; the packs add theirs with extendOptions. */
export const REVIEW_SCHEMA: OptionSchema = {
  valueOptions: ["base", "scope", "model", "prompt-file", "focus", "name"],
  booleanOptions: ["wait", "background", "adversarial", "no-cache"],
  listOptions: ["tag"],
  validators: [(options) => void jobLabels(options)],
};

export const CACHE_LIMIT = 20;
export const CACHE_VERSION = 2;
export const LOCAL_BASES: ReadonlyArray<string> = ["main", "master"];

/** The server calls a review target needs. */
export interface ReviewClient {
  readonly vcsStatus: () => Promise<ReadonlyArray<unknown>>;
  readonly vcsBase: () => Promise<{ readonly name?: string | undefined } | null | undefined>;
}

export const workingTree = (note?: string): ReviewTarget =>
  ({ kind: "working-tree", label: "working tree changes", ...(note ? { note } : {}) });

export const branchDiff = (base: string, note?: string): ReviewTarget =>
  ({ kind: "branch", label: `branch diff against ${base}`, base, ...(note ? { note } : {}) });

const target = () => import("../core/review-target.ts");

/**
 * Decide what a review looks at. When the server detects no base branch, a
 * local main or master branch is used. Without a usable base branch (none
 * found, or the current branch is the base itself) the review falls back to
 * the working tree and says so in `note`.
 */
export const resolveReviewTarget = (
  client: ReviewClient,
  workspace: string,
  options: { readonly scope?: string | undefined; readonly base?: string | undefined } = {},
): Promise<ReviewTarget> => target().then((core) => core.resolveReviewTargetPromise(client, workspace, options));

/**
 * Reject a --base that git cannot resolve before any job or session starts.
 * Outside a repository with commits git cannot tell, so the base is kept.
 */
export const assertReviewBase = (workspace: string, base: string | undefined): Promise<void> =>
  target().then((core) => core.assertReviewBasePromise(workspace, base));

/**
 * Whether the target has anything to review: the working tree or the staged
 * changes differ from HEAD, or HEAD has commits the base does not have. Null
 * when git cannot tell (no repository, no commit, unknown base).
 */
export const targetHasChanges = (workspace: string, reviewTarget: ReviewTarget): Promise<boolean | null> =>
  target().then((core) => core.targetHasChangesPromise(workspace, reviewTarget));

export function nothingToReview(target: ReviewTarget): string {
  const hint = target.kind === "staged"
    ? "Stage changes with git add, or review the working tree with --scope working-tree."
    : target.kind === "branch"
      ? `HEAD has no commits that ${target.base} does not have. Pass --base <ref> to compare with another ref.`
      : "Make changes, or pass --base <ref> to review a branch diff.";
  return `Nothing to review: git shows no ${target.label}. No OpenCode session was started. ${hint}`;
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
  const tokens = {
    input: a.tokens.input + b.tokens.input,
    output: a.tokens.output + b.tokens.output,
    reasoning: a.tokens.reasoning + b.tokens.reasoning,
    cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
    cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
  };
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  return { tokens, costUSD: a.costUSD + b.costUSD, steps: a.steps + b.steps, cacheHitRatio: prompt > 0 ? tokens.cacheRead / prompt : null };
}

/**
 * A key for the review cache: the same changes, target, model, focus and
 * adversarial model give the same key. Null when git cannot describe the
 * changes (no repository, no commit, unknown base).
 */
export const reviewCacheKey = (workspace: string, reviewTarget: ReviewTarget, parts: ReviewCacheParts): Promise<string | null> =>
  target().then((core) => core.reviewCacheKeyPromise(workspace, reviewTarget, parts));

export const cacheDir = (workspace: string): string => path.join(stateRoot(workspace), "review-cache");

export function cacheName(key: string): string {
  if (!/^[0-9a-f]+$/.test(key)) throw new TypeError(`Invalid review cache key "${key}".`);
  return `${key}.json`;
}

export function readReviewCache(workspace: string, key: string): ReviewCacheEntry | null {
  const entry = readJson(path.join(cacheDir(workspace), cacheName(key)));
  if (!isRecord(entry) || entry["version"] !== CACHE_VERSION || typeof entry["rendered"] !== "string") return null;
  return {
    jobId: String(entry["jobId"] ?? ""),
    createdAt: String(entry["createdAt"] ?? ""),
    model: stringField(entry, "model") ?? null,
    agent: stringField(entry, "agent") ?? null,
    rendered: entry["rendered"],
    summary: String(entry["summary"] ?? ""),
    usage: usageOrNull(entry["usage"]),
    verdict: verdictRecordOf(entry["verdict"]),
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

/** Remove all but the newest CACHE_LIMIT entries of the review cache. */
export function pruneReviewCache(workspace: string): void {
  const dir = cacheDir(workspace);
  const files = fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const mtime = mtimeOrNull(path.join(dir, name));
      return mtime === null ? [] : [{ name, mtime }];
    })
    .sort((a, b) => b.mtime - a.mtime);
  for (const { name } of files.slice(CACHE_LIMIT)) fs.rmSync(path.join(dir, name), { force: true });
}

/**
 * Save a finished review and keep only the newest entries. Best effort: a
 * failure (another review pruning at the same time, a full disk) only means
 * the review is not cached. Returns null when saved, else why it was not.
 * The file is written atomically; the Effect program is core/review-cache.ts.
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
    pruneReviewCache(workspace);
    return null;
  } catch (err) {
    return messageOf(err);
  }
}
