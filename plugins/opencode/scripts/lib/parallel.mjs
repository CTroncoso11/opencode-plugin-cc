// Parent jobs that run several task jobs: fanout, best-of and the queue.
// Each child is a normal task job run by its own task worker; fanout and
// best-of children run in their own git worktree. The parent keeps a
// snapshot of its children in `job.parallel`.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { commandSchema } from "./args.mjs";
import { EXIT, CompanionError, usageError } from "./errors.mjs";
import { configuredModel } from "./config.mjs";
import { connectChecked, printJobReport, requireJob } from "./cli.mjs";
import { parseModel, validateModel } from "./opencode-server.mjs";
import { runCommand } from "./process.mjs";
import { upsertJob } from "./state.mjs";
import { findJob, isActiveJob } from "./job-control.mjs";
import { createJobRecord, runTrackedJob } from "./tracked-jobs.mjs";
import { createJobWorktree, diffJobWorktree, applyJobWorktree, discardJobWorktree } from "./worktree.mjs";
import { spawnJobProcess, startTaskWorker } from "./task-launch.mjs";
import { runJobs } from "./job-wait.mjs";

const TASK_OPTIONS_NOT_ACCEPTED = new Set(["resume-last", "resume-job", "fresh", "wait"]);
const NOT_FORWARDED = new Set([
  "cwd", "workspace", "background", "wait", "resume-last", "resume-job", "fresh", "prompt-file", "isolate",
  "job-id", "title", "task", "tasks-file", "models", "concurrency", "apply", "base", "json", "stop-on-failure", "all",
]);
const VERIFY_TIMEOUT_MS = 10 * 60_000;
const VERIFY_OUTPUT_CHARS = 4000;

/**
 * A parent command's schema: its own options plus every task option (also
 * those other modules added with extendOptions), so task flags such as
 * --model, --agent, --verify or --max-cost reach each child.
 * @param {import("./args.mjs").OptionSchema} taskSchema
 * @param {import("./args.mjs").OptionSchema} own
 * @returns {import("./args.mjs").OptionSchema}
 */
export function withTaskOptions(taskSchema, own) {
  const task = commandSchema("task", taskSchema);
  const keep = (list) => list.filter((name) => !TASK_OPTIONS_NOT_ACCEPTED.has(name));
  return {
    valueOptions: [...new Set([...keep(task.valueOptions), ...(own.valueOptions ?? [])])],
    booleanOptions: [...new Set([...keep(task.booleanOptions), ...(own.booleanOptions ?? [])])],
    listOptions: [...new Set([...keep(task.listOptions), ...(own.listOptions ?? [])])],
    validators: [...task.validators, ...(own.validators ?? [])],
  };
}

/**
 * The parsed options a child task keeps as `request.flags`.
 * @param {Record<string, unknown>} options
 * @returns {Record<string, unknown>}
 */
export function forwardedFlags(options) {
  return Object.fromEntries(Object.entries(options).filter(([key]) => !NOT_FORWARDED.has(key)));
}

/**
 * A task request like `task` builds, for a child job.
 * @param {string} workspace
 * @param {Record<string, unknown>} options
 * @param {string} taskText
 * @param {{ model?: string, agent?: string }} [overrides]
 */
export function taskRequest(workspace, options, taskText, overrides = {}) {
  const agentName = overrides.agent ?? options.agent ?? "build";
  const { model } = configuredModel(overrides.model ?? options.model, { workspace, command: "task" });
  return { taskText, agentName, isWrite: agentName !== "plan", resumeSessionId: null, model: model ?? null, flags: forwardedFlags(options) };
}

/**
 * Connect once and reject any unknown model before a job is created.
 * @param {string} workspace
 * @param {(string|null)[]} models
 */
export async function checkModels(workspace, models) {
  const unique = [...new Set(models.filter(Boolean))];
  for (const model of unique) parseModel(model);
  const client = await connectChecked(workspace, undefined);
  for (const model of unique) await validateModel(client, model);
}

/**
 * The commit the children start from. Fails outside a git repository.
 * @param {string} workspace
 * @param {string} ref
 * @param {string} command
 * @returns {Promise<{ base: string, dirty: boolean }>}
 */
export async function resolveBase(workspace, ref, command) {
  const resolved = await runCommand("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: workspace });
  if (resolved.exitCode !== 0) {
    throw usageError(`${command} runs each task in a git worktree; "${ref}" is not a commit in ${workspace}.`);
  }
  const status = await runCommand("git", ["status", "--porcelain"], { cwd: workspace });
  return { base: resolved.stdout.trim(), dirty: status.stdout.trim() !== "" };
}

/**
 * Create the child task jobs of a parent, each in its own worktree when
 * `base` is given. A child whose worktree cannot be created fails at once.
 * @param {string} workspace
 * @param {object} parent
 * @param {{ label: string, title: string, request: object }[]} specs
 * @param {string|null} base
 * @returns {Promise<object[]>} the parent's child entries
 */
export async function createChildren(workspace, parent, specs, base) {
  const entries = [];
  for (const [index, spec] of specs.entries()) {
    const child = createJobRecord(workspace, "task", {
      title: spec.title, agent: spec.request.agentName, model: spec.request.model, request: spec.request, parentJobId: parent.id,
    });
    const entry = newEntry(index + 1, child.id, spec);
    if (base) {
      try {
        const worktree = await createJobWorktree(workspace, child.id, base);
        upsertJob(workspace, { id: child.id, worktree });
      } catch (err) {
        upsertJob(workspace, { id: child.id, status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage: err.message });
      }
    }
    entries.push(entry);
  }
  saveEntries(workspace, parent.id, entries);
  return entries;
}

/**
 * @param {number} n
 * @param {string} jobId
 * @param {{ label: string, title: string, request: object }} spec
 */
export function newEntry(n, jobId, spec) {
  return {
    n, jobId, label: spec.label, title: spec.title, model: spec.request.model, status: "pending",
    files: [], insertions: 0, deletions: 0, costUSD: null, tokens: null, durationMs: null, verify: null,
    overlaps: [], applied: null, conflicts: [], discarded: false, error: null,
  };
}

/**
 * @param {string} workspace
 * @param {string} parentId
 * @param {object[]} entries
 */
export function saveEntries(workspace, parentId, entries) {
  const parent = findJob(workspace, parentId);
  upsertJob(workspace, { id: parentId, parallel: { ...parent?.parallel, children: entries } });
}

/**
 * The parent job's child entries.
 * @param {object} parent
 * @returns {object[]}
 */
export function parentEntries(parent) {
  return parent?.parallel?.children ?? [];
}

/**
 * Run a shell command, for --verify when no other module handles it.
 * @param {string} cmd
 * @param {string} cwd
 * @returns {Promise<{ exitCode: number, output: string }>}
 */
export function runShell(cmd, cwd) {
  return new Promise((resolve) => {
    let output = "";
    const proc = spawn(cmd, { cwd, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => proc.kill(), VERIFY_TIMEOUT_MS);
    const collect = (chunk) => {
      output = (output + chunk).slice(-VERIFY_OUTPUT_CHARS * 2);
    };
    proc.stdout.on("data", collect);
    proc.stderr.on("data", collect);
    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, output: String(err) });
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, output: output.slice(-VERIFY_OUTPUT_CHARS).trim() });
    });
  });
}

/**
 * After a child task finished: run its --verify command where it worked,
 * unless a job hook already recorded a verify result.
 * @param {string} workspace
 * @param {object} job
 * @returns {Promise<object>} the current job record
 */
export async function verifyChild(workspace, job) {
  const cmd = job.request?.flags?.verify;
  if (job.status !== "completed" || typeof cmd !== "string" || !cmd || job.verify) return job;
  const directory = job.worktree?.path ?? workspace;
  const result = await runShell(cmd, directory);
  upsertJob(workspace, { id: job.id, verify: { cmd, passed: result.exitCode === 0, attempts: 1, output: result.output } });
  return findJob(workspace, job.id);
}

/**
 * Totals of a `git diff --stat` summary line.
 * @param {string|null|undefined} stat
 * @returns {{ insertions: number, deletions: number }}
 */
export function statTotals(stat) {
  const last = String(stat ?? "").trim().split("\n").pop() ?? "";
  const count = (word) => Number(new RegExp(`(\\d+) ${word}`).exec(last)?.[1] ?? 0);
  return { insertions: count("insertion"), deletions: count("deletion") };
}

/**
 * Refresh one entry from its job record and worktree.
 * @param {string} workspace
 * @param {object} entry
 * @returns {Promise<object>}
 */
export async function inspectEntry(workspace, entry) {
  const job = findJob(workspace, entry.jobId);
  if (!job) return { ...entry, status: entry.status === "pending" ? "missing" : entry.status };
  const started = new Date(job.createdAt).getTime();
  const ended = job.completedAt ? new Date(job.completedAt).getTime() : NaN;
  const next = {
    ...entry,
    status: job.status,
    model: job.model ?? entry.model,
    costUSD: job.usage?.costUSD ?? null,
    tokens: job.usage ? job.usage.tokens.input + job.usage.tokens.output + job.usage.tokens.reasoning : null,
    durationMs: Number.isFinite(ended - started) ? ended - started : null,
    verify: job.verify ? { passed: job.verify.passed } : null,
    error: job.errorMessage ?? null,
    worktree: job.worktree && fs.existsSync(job.worktree.path) ? { path: job.worktree.path, branch: job.worktree.branch } : null,
  };
  if (next.worktree) {
    try {
      const diff = await diffJobWorktree(workspace, job.worktree);
      Object.assign(next, { files: diff.files, ...statTotals(diff.stat) });
    } catch (err) {
      next.error = next.error ?? err.message;
    }
  } else if (!job.worktree && job.filesChanged?.files) {
    Object.assign(next, { files: job.filesChanged.files, ...statTotals(job.filesChanged.stat) });
  }
  return next;
}

/**
 * The parent's entries, refreshed from the child jobs and their worktrees.
 * @param {string} workspace
 * @param {object} parent
 * @returns {Promise<object[]>}
 */
export async function refreshEntries(workspace, parent) {
  const entries = await Promise.all(parentEntries(parent).map((entry) =>
    entry.applied || entry.discarded ? entry : inspectEntry(workspace, entry)));
  return markOverlaps(entries);
}

/**
 * A short title from a prompt's first line.
 * @param {string} prompt
 * @param {string} fallback
 * @returns {string}
 */
export function deriveTitle(prompt, fallback) {
  const first = String(prompt).split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  return (first.length > 60 ? `${first.slice(0, 57)}...` : first) || fallback;
}

/**
 * Files that more than one completed child changed.
 * @param {object[]} entries
 * @returns {object[]} the entries with `overlaps` set
 */
export function markOverlaps(entries) {
  const owners = new Map();
  for (const entry of entries) {
    if (entry.status !== "completed" || entry.discarded) continue;
    for (const file of entry.files) owners.set(file, [...(owners.get(file) ?? []), entry.n]);
  }
  return entries.map((entry) => ({
    ...entry,
    overlaps: entry.files.filter((file) => (owners.get(file) ?? []).length > 1),
  }));
}

/**
 * Whether an entry still has a worktree with changes to apply.
 * @param {object} entry
 * @returns {boolean}
 */
export function isApplicable(entry) {
  return entry.status === "completed" && !entry.applied && !entry.discarded && !!entry.worktree && entry.files.length > 0;
}

/**
 * Remove a child's worktree and branch, and forget it on the child job.
 * @param {string} workspace
 * @param {object} entry - changed in place
 */
async function removeWorktree(workspace, entry) {
  const job = findJob(workspace, entry.jobId);
  if (job?.worktree) {
    await discardJobWorktree(workspace, job.worktree);
    upsertJob(workspace, { id: job.id, worktree: null });
  }
  entry.worktree = null;
}

/**
 * Throw a child's changes away.
 * @param {string} workspace
 * @param {object} entry - changed in place
 */
export async function discardEntry(workspace, entry) {
  await removeWorktree(workspace, entry);
  entry.discarded = true;
}

/**
 * Apply children one after the other. Each patch is checked against the
 * working tree as the earlier ones left it; a child with a conflict writes
 * nothing and keeps its worktree. An applied child's worktree is removed.
 * A child whose verify command failed is skipped.
 * @param {string} workspace
 * @param {object[]} entries - changed in place
 * @param {number[]} [only] - entry numbers; default every applicable entry
 * @returns {Promise<{ applied: object[], conflicted: object[], skipped: object[] }>}
 */
export async function applyEntries(workspace, entries, only) {
  const outcome = { applied: [], conflicted: [], skipped: [] };
  for (const entry of entries) {
    if (only && !only.includes(entry.n)) continue;
    if (!isApplicable(entry)) continue;
    if (entry.verify?.passed === false && !only) {
      outcome.skipped.push(entry);
      continue;
    }
    const job = findJob(workspace, entry.jobId);
    const result = await applyJobWorktree(workspace, job.worktree);
    if (result.applied) {
      entry.applied = true;
      entry.conflicts = [];
      await removeWorktree(workspace, entry).catch((err) => {
        entry.error = `Applied, but its worktree was not removed: ${err.message}`;
      });
      outcome.applied.push(entry);
    } else {
      entry.applied = false;
      entry.conflicts = result.conflicts;
      outcome.conflicted.push(entry);
    }
  }
  return outcome;
}

/**
 * Record the files applied to the workspace on the parent job.
 * @param {string} workspace
 * @param {string} parentId
 * @param {object[]} entries
 */
export function saveAppliedFiles(workspace, parentId, entries) {
  const files = [...new Set(entries.filter((e) => e.applied).flatMap((e) => e.files))].sort();
  upsertJob(workspace, { id: parentId, filesChanged: files.length > 0 ? { files, stat: null } : null });
}

/**
 * Describe an apply outcome in a few lines.
 * @param {{ applied: object[], conflicted: object[], skipped: object[] }} outcome
 * @param {string} noun - "task" or "candidate"
 * @returns {string[]}
 */
export function describeApply(outcome, noun) {
  return [
    ...outcome.applied.map((e) => `Applied ${noun} ${e.n} (${e.jobId}): ${e.files.length} file(s).${e.error ? ` ${e.error}` : ""}`),
    ...outcome.conflicted.map((e) => `Conflict in ${noun} ${e.n} (${e.jobId}): ${e.conflicts.join(", ")}. Nothing of it was written; its worktree is kept.`),
    ...outcome.skipped.map((e) => `Skipped ${noun} ${e.n} (${e.jobId}): its verify command failed. Apply it by number to force it.`),
  ];
}

/**
 * Run the children of a parent job and keep its snapshot current.
 * @param {string} workspace
 * @param {string} parentId
 * @param {{ concurrency?: number, report: Function, log: Function }} opts
 * @returns {Promise<object[]>} the refreshed entries
 */
export async function runChildren(workspace, parentId, { concurrency, report, log }) {
  let entries = parentEntries(findJob(workspace, parentId));
  const total = entries.length;
  let done = entries.filter((entry) => !isActiveJob(findJob(workspace, entry.jobId))).length;
  report("running", `Running ${total} task(s), ${done} already finished`);
  await runJobs(workspace, entries.map((entry) => entry.jobId), {
    start: (id) => {
      log(`Starting ${id}`);
      startTaskWorker(workspace, id);
    },
    concurrency,
    shouldStop: () => findJob(workspace, parentId)?.status === "cancelled",
    onSettled: async (job) => {
      const current = await verifyChild(workspace, job);
      done += 1;
      log(`${current.id} ${current.status}${current.verify ? `, verify ${current.verify.passed ? "passed" : "failed"}` : ""} (${done}/${total})`);
      report("running", `${done}/${total} task(s) finished`);
    },
  });
  entries = await refreshEntries(workspace, findJob(workspace, parentId));
  saveEntries(workspace, parentId, entries);
  return entries;
}

/**
 * Run a parent job in this process, or start it in a detached process.
 * @param {string} workspace
 * @param {object} parent
 * @param {{ command: string, background: boolean, coordinate: () => Promise<void>, started: string[] }} opts
 * @returns {Promise<number>} the exit code
 */
export async function launchParent(workspace, parent, { command, background, coordinate, started }) {
  if (background) {
    spawnJobProcess(workspace, parent.id, command);
    for (const line of started) console.log(line);
    console.log(`Wait for it with: wait-and-result ${parent.id}`);
    return EXIT.OK;
  }
  for (const line of started) console.log(line);
  await coordinate().catch(() => {});
  return printJobReport(workspace, parent.id);
}

/**
 * Run the parent's tracked job: children first, then `finish`.
 * @param {string} workspace
 * @param {string} parentId
 * @param {(entries: object[], tools: { report: Function, log: Function }) => Promise<{ text: string, error?: string }>} finish
 * @param {{ concurrency?: number }} [opts]
 */
export function coordinateParent(workspace, parentId, finish, opts = {}) {
  return runTrackedJob(workspace, { id: parentId }, async ({ report, log }) => {
    const entries = await runChildren(workspace, parentId, { ...opts, report, log });
    if (findJob(workspace, parentId)?.status === "cancelled") throw new Error("Cancelled by user");
    report("finalizing", "Comparing results...");
    const { text, error } = await finish(entries, { report, log });
    if (error) throw new Error(error);
    return { rendered: text, summary: text.slice(0, 500) };
  });
}

/**
 * The parent job named on the command line, for the follow-up actions.
 * @param {string} ref
 * @param {string} cwdWorkspace
 * @param {string} type
 * @returns {{ job: object, workspace: string }}
 */
export function requireParent(ref, cwdWorkspace, type) {
  if (!ref) throw usageError(`Name the ${type} job.`);
  const located = requireJob(ref, cwdWorkspace);
  if (located.job.type !== type) throw usageError(`Job ${located.job.id} is a ${located.job.type} job, not a ${type} job.`);
  if (isActiveJob(located.job)) {
    throw new CompanionError(`Job ${located.job.id} is still ${located.job.status}. Use wait-and-result ${located.job.id}.`, EXIT.RUNNING);
  }
  return located;
}

/**
 * Entry numbers from the command line.
 * @param {string[]} words
 * @param {object[]} entries
 * @returns {number[]|undefined}
 */
export function entryNumbers(words, entries) {
  if (words.length === 0) return undefined;
  return words.flatMap((word) => word.split(",")).filter(Boolean).map((word) => {
    const n = Number(word);
    if (!entries.some((entry) => entry.n === n)) throw usageError(`No entry ${word}; use a number from 1 to ${entries.length}.`);
    return n;
  });
}

/**
 * Print the diff of one child's worktree.
 * @param {string} workspace
 * @param {object} entry
 */
async function printEntryDiff(workspace, entry) {
  const job = findJob(workspace, entry.jobId);
  if (!job?.worktree || !fs.existsSync(job.worktree.path)) {
    throw new CompanionError(`Entry ${entry.n} (${entry.jobId}) has no worktree any more${entry.applied ? "; it was applied" : ""}.`, EXIT.NOT_FOUND);
  }
  const diff = await diffJobWorktree(workspace, job.worktree);
  console.log(`# ${entry.n}. ${entry.label} (${entry.jobId})`);
  console.log(`Worktree: ${job.worktree.path} (branch ${job.worktree.branch})`);
  console.log("");
  console.log(diff.stat || "No changes.");
  if (diff.patch) {
    console.log("");
    console.log(diff.patch.replace(/\s+$/, ""));
  }
}

/**
 * Print the diffs of the entries that still have a worktree.
 * @param {string} workspace
 * @param {object[]} entries
 * @param {number[]} [only]
 */
export async function printDiffs(workspace, entries, only) {
  const shown = entries.filter((e) => e.worktree && (!only || only.includes(e.n)));
  if (shown.length === 0) console.log("No entry has a worktree any more.");
  for (const entry of shown) {
    await printEntryDiff(workspace, entry);
    console.log("");
  }
}

/**
 * Remove the worktrees of the entries not applied yet, and save the parent.
 * @param {string} workspace
 * @param {string} parentId
 * @param {object[]} entries
 * @param {number[]|undefined} only
 * @param {string} noun - "task" or "candidate"
 */
export async function discardEntries(workspace, parentId, entries, only, noun) {
  const targets = entries.filter((e) => e.worktree && !e.applied && (!only || only.includes(e.n)));
  for (const entry of targets) await discardEntry(workspace, entry);
  saveEntries(workspace, parentId, entries);
  console.log(targets.length > 0 ? `Discarded ${targets.map((e) => `${noun} ${e.n}`).join(", ")}.` : "Nothing to discard.");
}
