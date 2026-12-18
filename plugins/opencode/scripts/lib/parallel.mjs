// Parent jobs that run several task jobs: fanout, best-of and the queue.
// Each child is a normal task job run by its own task worker; fanout and
// best-of children run in their own git worktree. The parent keeps a
// snapshot of its children in `job.parallel`.

import fs from "node:fs";
import { commandSchema } from "./args.mjs";
import { EXIT, CompanionError, usageError } from "./errors.mjs";
import { configuredModel } from "./config.mjs";
import { commandName, connectChecked, requireJob } from "./cli.mjs";
import { parseModel, validateModel } from "./opencode-server.mjs";
import { runCommand } from "./process.mjs";
import { runVerifyCommand } from "./verify.mjs";
import { updateState, upsertJob } from "./state.mjs";
import { activeChildJobs, findJob, isActiveJob } from "./job-control.mjs";
import { latestAttempt } from "./model-routing.mjs";
import { createJobRecord, runTrackedJob } from "./tracked-jobs.mjs";
import { createJobWorktree, diffJobWorktree, applyJobWorktree, discardJobWorktree } from "./worktree.mjs";
import { spawnJobProcess, startTaskWorker } from "./task-launch.mjs";
import { awaitJobReport, parseMaxWait, runJobs } from "./job-wait.mjs";

const TASK_OPTIONS_NOT_ACCEPTED = new Set(["resume-last", "resume-job", "fresh", "wait", "approve"]);
const NOT_FORWARDED = new Set([
  "cwd", "workspace", "background", "wait", "resume-last", "resume-job", "fresh", "prompt-file", "isolate",
  "job-id", "title", "task", "tasks-file", "models", "concurrency", "apply", "base", "json", "stop-on-failure", "all",
  "setup", "max-wait",
]);
const FOREGROUND_WAIT_SECONDS = 570;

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
  const merge = (key) => [...new Set([...task[key].filter((name) => !TASK_OPTIONS_NOT_ACCEPTED.has(name)), ...(own[key] ?? [])])];
  return {
    valueOptions: merge("valueOptions"),
    booleanOptions: merge("booleanOptions"),
    listOptions: merge("listOptions"),
    optionalValueOptions: merge("optionalValueOptions"),
    validators: [...task.validators, rejectIsolate, ...(own.validators ?? [])],
  };
}

/**
 * --isolate has no effect on a parent command: fanout and best-of always run
 * each child in its own worktree, queued tasks always run in the workspace.
 * @param {Record<string, unknown>} options
 */
function rejectIsolate(options) {
  if (!options.isolate) return;
  const command = commandName();
  throw usageError(command === "queue"
    ? "Queued tasks run in the workspace one after another; --isolate is not supported. Use fanout to run tasks in worktrees."
    : `${command} already runs each task in its own git worktree; leave out --isolate.`);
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
  const inside = await runCommand("git", ["rev-parse", "--is-inside-work-tree"], { cwd: workspace });
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    throw usageError(`${command} runs each task in a git worktree; ${workspace} is not a git repository.`);
  }
  const resolved = await runCommand("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: workspace });
  if (resolved.exitCode !== 0) {
    const hasCommits = (await runCommand("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: workspace })).exitCode === 0;
    throw usageError(hasCommits
      ? `${command} runs each task in a git worktree; "${ref}" is not a commit in ${workspace}.`
      : `${command} runs each task in a git worktree from a commit; ${workspace} has no commits yet.`);
  }
  const status = await runCommand("git", ["status", "--porcelain"], { cwd: workspace });
  return { base: resolved.stdout.trim(), dirty: status.stdout.trim() !== "" };
}

/**
 * Create one child task job of a parent and its entry.
 * @param {string} workspace
 * @param {string} parentId
 * @param {{ label: string, title: string, request: object }} spec
 * @param {number} n - the entry number
 * @returns {object} the entry
 */
export function createChildJob(workspace, parentId, spec, n) {
  const child = createJobRecord(workspace, "task", {
    title: spec.title, agent: spec.request.agentName, model: spec.request.model, request: spec.request, parentJobId: parentId,
  });
  return newEntry(n, child.id, spec);
}

/**
 * Create the child task jobs of a parent, each in its own worktree when
 * `base` is given. A child whose worktree cannot be created fails at once.
 * @param {string} workspace
 * @param {string} parentId
 * @param {{ label: string, title: string, request: object }[]} specs
 * @param {string|null} base
 * @returns {Promise<object[]>} the parent's child entries
 */
export async function createChildren(workspace, parentId, specs, base) {
  const entries = [];
  for (const [index, spec] of specs.entries()) {
    const entry = createChildJob(workspace, parentId, spec, index + 1);
    if (base) {
      try {
        const worktree = await createJobWorktree(workspace, entry.jobId, base);
        upsertJob(workspace, { id: entry.jobId, worktree });
        entry.worktree = { path: worktree.path, branch: worktree.branch };
      } catch (err) {
        upsertJob(workspace, { id: entry.jobId, status: "failed", phase: "failed", completedAt: new Date().toISOString(), errorMessage: err.message });
        Object.assign(entry, { status: "failed", error: err.message });
      }
    }
    entries.push(entry);
  }
  saveEntries(workspace, parentId, entries);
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
    overlaps: [], applied: null, conflicts: [], discarded: false, error: null, worktree: null,
  };
}

/**
 * Save the parent's entries with what they add up to: the models used, and
 * the files changed in the workspace (the applied ones; for the queue every
 * child's, since queued tasks work in the workspace itself).
 * @param {string} workspace
 * @param {string} parentId
 * @param {object[]} entries
 * @param {object} [extra] - more fields for the parent job
 */
export function saveEntries(workspace, parentId, entries, extra = {}) {
  const parent = findJob(workspace, parentId);
  const inWorkspace = parent?.parallel?.kind === "queue" ? entries : entries.filter((e) => e.applied);
  const files = [...new Set(inWorkspace.flatMap((e) => e.files))].sort();
  const models = [...new Set(entries.map((e) => e.model).filter(Boolean))];
  upsertJob(workspace, {
    id: parentId,
    parallel: { ...parent?.parallel, children: entries },
    model: models.length > 0 ? models.join(", ") : null,
    filesChanged: { files, stat: null },
    ...extra,
  });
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
 * Run the parent's --setup command in a child's worktree before the child
 * starts. A failed setup fails the child.
 * @param {string} workspace
 * @param {object} job
 * @param {string} cmd
 * @returns {Promise<boolean>} whether the child can start
 */
async function setupChild(workspace, job, cmd) {
  const result = await runVerifyCommand(cmd, { cwd: job.worktree.path });
  if (result.passed) return true;
  if (findJob(workspace, job.id)?.status === "pending") {
    upsertJob(workspace, {
      id: job.id, status: "failed", phase: "failed", completedAt: new Date().toISOString(),
      errorMessage: `The setup command failed (exit ${result.exitCode}): ${result.output.slice(-500)}`,
    });
  }
  return false;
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
 * A child job, or the last attempt of its --escalate chain.
 * @param {string} workspace
 * @param {string} jobId
 * @returns {object|null}
 */
function childAttempt(workspace, jobId) {
  const job = findJob(workspace, jobId);
  return job ? latestAttempt(workspace, job) : null;
}

/**
 * An entry updated from its child job's record, without reading git.
 * @param {object} entry
 * @param {object|null} job
 * @returns {object}
 */
export function entryFromJob(entry, job) {
  if (!job) return { ...entry, status: entry.status === "pending" ? "missing" : entry.status };
  const started = new Date(job.createdAt).getTime();
  const ended = job.completedAt ? new Date(job.completedAt).getTime() : NaN;
  return {
    ...entry,
    jobId: job.id,
    status: job.status,
    model: job.model ?? entry.model,
    costUSD: (job.routing?.chain?.usage ?? job.usage)?.costUSD ?? null,
    tokens: job.usage ? job.usage.tokens.input + job.usage.tokens.output + job.usage.tokens.reasoning : null,
    durationMs: Number.isFinite(ended - started) ? ended - started : null,
    verify: job.verify ? { passed: job.verify.passed } : null,
    error: job.errorMessage ?? null,
    worktree: job.worktree && fs.existsSync(job.worktree.path) ? { path: job.worktree.path, branch: job.worktree.branch } : null,
  };
}

/**
 * The parent's entries with the current state of each child job not applied
 * or discarded yet. Reads no git, so a report stays true while the children
 * run, after a cancel, or after the coordinator stopped.
 * @param {object} parent
 * @returns {object[]}
 */
export function liveEntries(parent) {
  const entries = parentEntries(parent);
  if (entries.length === 0 || !parent.workspace) return entries;
  return entries.map((entry) => (entry.applied || entry.discarded ? entry : entryFromJob(entry, childAttempt(parent.workspace, entry.jobId))));
}

/**
 * Refresh one entry from its job record and worktree.
 * @param {string} workspace
 * @param {object} entry
 * @returns {Promise<object>}
 */
export async function inspectEntry(workspace, entry) {
  const job = childAttempt(workspace, entry.jobId);
  const next = entryFromJob(entry, job);
  if (!job) return next;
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
 * Refresh a settled child's entry and save the parent. The child's own
 * --verify hook has already checked it. An escalated child's entry follows
 * its last attempt.
 * @param {string} workspace
 * @param {string} parentId
 * @param {object[]} entries - changed in place
 * @param {number} index
 * @returns {Promise<object>} the child job (its last attempt)
 */
export async function settleChild(workspace, parentId, entries, index) {
  entries[index] = await inspectEntry(workspace, entries[index]);
  saveEntries(workspace, parentId, entries);
  return findJob(workspace, entries[index].jobId);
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
 * Remove a child's worktree and branch, and forget it on every job that
 * used it (the child and its escalation retries). A folder another process
 * still holds (Windows) stays on those jobs, marked `state`, so
 * `discard <child>` can remove it and its branch later.
 * @param {string} workspace
 * @param {object} entry - changed in place
 * @param {"applied"|"discarded"} state
 */
async function removeWorktree(workspace, entry, state) {
  const job = findJob(workspace, entry.jobId);
  if (job?.worktree) {
    const { leftover } = await discardJobWorktree(workspace, job.worktree);
    const at = new Date().toISOString();
    updateState(workspace, (current) => {
      for (const record of current.jobs ?? []) {
        if (record.worktree?.path !== job.worktree.path) continue;
        record.isolation = { ...record.isolation, state, at };
        if (!leftover) record.worktree = null;
        record.updatedAt = at;
      }
    });
    if (leftover) entry.error = `Its worktree folder is still in use and was kept: ${leftover}. Remove it later with: discard ${job.id}`;
  }
  entry.worktree = null;
}

/**
 * Throw a child's changes away.
 * @param {string} workspace
 * @param {object} entry - changed in place
 */
export async function discardEntry(workspace, entry) {
  await removeWorktree(workspace, entry, "discarded");
  entry.discarded = true;
}

/**
 * Remove the worktrees of finished children that changed nothing: nothing
 * is left to apply, and a pending worktree would keep the job forever.
 * @param {string} workspace
 * @param {object[]} entries - changed in place
 */
async function removeEmptyWorktrees(workspace, entries) {
  for (const entry of entries) {
    if (!entry.worktree || entry.files.length > 0 || entry.applied || entry.discarded) continue;
    if (isActiveJob(findJob(workspace, entry.jobId))) continue;
    await removeWorktree(workspace, entry, "discarded").catch((err) => {
      entry.error = entry.error ?? `Its empty worktree was not removed: ${err.message}`;
    });
    entry.emptyRemoved = true;
  }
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
      await removeWorktree(workspace, entry, "applied").catch((err) => {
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
 * Run the children of a parent job and keep its snapshot current: each
 * child's entry is saved as soon as it settles. With `setup`, the command
 * runs in each child's worktree before the child starts.
 * @param {string} workspace
 * @param {string} parentId
 * @param {{ concurrency?: number, setup?: string|null, report: Function, log: Function }} opts
 * @returns {Promise<object[]>} the refreshed entries
 */
export async function runChildren(workspace, parentId, { concurrency, setup, report, log }) {
  const entries = parentEntries(findJob(workspace, parentId));
  const total = entries.length;
  let done = entries.filter((entry) => !isActiveJob(findJob(workspace, entry.jobId))).length;
  report("running", `Running ${total} task(s), ${done} already finished`);
  await runJobs(workspace, entries.map((entry) => entry.jobId), {
    start: async (id) => {
      const child = findJob(workspace, id);
      if (setup && child?.worktree) {
        log(`Setting up ${id}: ${setup}`);
        if (!await setupChild(workspace, child, setup)) return;
      }
      if (findJob(workspace, id)?.status !== "pending") return;
      log(`Starting ${id}`);
      await startTaskWorker(workspace, id);
    },
    concurrency,
    shouldStop: () => findJob(workspace, parentId)?.status === "cancelled",
    onSettled: async (job, id) => {
      const current = await settleChild(workspace, parentId, entries, entries.findIndex((e) => e.jobId === id || e.jobId === job.id));
      done += 1;
      log(`${current.id} ${current.status}${current.verify ? `, verify ${current.verify.passed ? "passed" : "failed"}` : ""} (${done}/${total})`);
      report("running", `${done}/${total} task(s) finished`);
    },
  });
  const refreshed = await refreshEntries(workspace, findJob(workspace, parentId));
  await removeEmptyWorktrees(workspace, refreshed);
  saveEntries(workspace, parentId, refreshed);
  return refreshed;
}

/**
 * Create a fanout or best-of parent job and its children, then start its
 * coordinator.
 * @param {string} workspace
 * @param {string} type - "fanout" or "best-of"
 * @param {{ title: string, request: object, specs: object[], base: string, background: boolean, maxWait: number, describe: (entries: object[]) => string[] }} opts
 * @returns {Promise<number>} the exit code
 */
export async function startParent(workspace, type, { title, request, specs, base, background, maxWait, describe }) {
  const parent = createJobRecord(workspace, type, {
    title, agent: specs[0].request.agentName, model: null, request, parallel: { kind: type, base, children: [] },
  });
  const entries = await createChildren(workspace, parent.id, specs, base);
  return launchParent(workspace, parent, {
    command: type,
    background,
    maxWait,
    started: [`OpenCode ${type} started${background ? " in background" : ""}: ${parent.id}`, ...describe(entries)],
  });
}

/**
 * Start a parent job's coordinator in a detached process, so the children
 * are coordinated to the end even if this process is killed. In the
 * foreground, wait for it at most `maxWait` seconds (default 570, under the
 * 10-minute Bash limit), then print its report or a "still running" line.
 * @param {string} workspace
 * @param {object} parent
 * @param {{ command: string, background: boolean, started: string[], maxWait?: number }} opts
 * @returns {Promise<number>} the exit code
 */
export async function launchParent(workspace, parent, { command, background, started, maxWait }) {
  const startedAt = Date.now();
  await spawnJobProcess(workspace, parent.id, command);
  for (const line of started) console.log(line);
  if (background) {
    console.log(`Wait for it with: wait-and-result ${parent.id} --cwd "${workspace}"`);
    return EXIT.OK;
  }
  return awaitJobReport(workspace, parent.id, { startedAt, deadline: startedAt + (maxWait ?? FOREGROUND_WAIT_SECONDS) * 1000 });
}

/**
 * --max-wait of a foreground parent command, in seconds.
 * @param {Record<string, unknown>} options
 * @returns {number}
 */
export function parentMaxWait(options) {
  return parseMaxWait(options["max-wait"], FOREGROUND_WAIT_SECONDS);
}

/**
 * Run the parent's tracked job: children first, then `finish`.
 * @param {string} workspace
 * @param {string} parentId
 * @param {string} type
 * @param {(entries: object[], parent: object) => Promise<{ text: string, error?: string }>} finish
 * @returns {Promise<number>} the exit code
 */
export async function coordinateParent(workspace, parentId, type, finish) {
  const parent = findJob(workspace, parentId);
  if (!parent || parent.type !== type) throw usageError(`No ${type} job ${parentId} in ${workspace}.`);
  await runTrackedJob(workspace, { id: parentId }, async ({ report, log }) => {
    const entries = await runChildren(workspace, parentId, {
      concurrency: parent.request?.concurrency, setup: parent.request?.setup ?? null, report, log,
    });
    if (findJob(workspace, parentId)?.status === "cancelled") throw new Error("Cancelled by user");
    report("finalizing", "Comparing results...");
    const { text, error } = await finish(entries, parent);
    if (error) throw new Error(error);
    return { rendered: text, summary: text.slice(0, 500) };
  }).catch(() => {});
  return findJob(workspace, parentId)?.status === "completed" ? EXIT.OK : EXIT.FAILED;
}

/**
 * The parent job named on the command line, for the follow-up actions.
 * Refused while the parent or any of its children is still active.
 * @param {string} ref
 * @param {string} cwdWorkspace
 * @param {string} type
 * @returns {{ job: object, workspace: string }}
 */
export function requireParent(ref, cwdWorkspace, type) {
  if (!ref) throw usageError(`Name the ${type} job.`);
  const located = requireJob(ref, cwdWorkspace);
  const { job, workspace } = located;
  if (job.type !== type) throw usageError(`Job ${job.id} is a ${job.type} job, not a ${type} job.`);
  if (isActiveJob(job)) {
    throw new CompanionError(`Job ${job.id} is still ${job.status}. Use wait-and-result ${job.id}.`, EXIT.RUNNING);
  }
  const active = activeChildJobs(workspace, job.id).map((j) => j.id);
  if (active.length > 0) {
    throw new CompanionError(
      `Job ${job.id} stopped, but its child job(s) ${active.join(", ")} still run. Wait for them, or stop them with: cancel ${job.id}`,
      EXIT.RUNNING,
    );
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

/**
 * The follow-up actions on a finished parent: `diff`, `discard` and `apply`,
 * plus the command's own `actions`.
 * @param {string[]} words - the action, the job reference, entry numbers
 * @param {string} cwdWorkspace
 * @param {{ type: string, noun: string, actions?: Record<string, (ctx: { job: object, workspace: string, entries: object[], only: number[]|undefined }) => Promise<number>> }} opts
 * @returns {Promise<number>} the exit code
 */
export async function followUpParent([action, ref, ...rest], cwdWorkspace, { type, noun, actions = {} }) {
  const { job, workspace } = requireParent(ref, cwdWorkspace, type);
  const entries = await refreshEntries(workspace, job);
  const only = entryNumbers(rest, entries);
  if (actions[action]) return actions[action]({ job, workspace, entries, only });
  if (action === "diff") {
    await printDiffs(workspace, entries, only);
    return EXIT.OK;
  }
  if (action === "discard") {
    await discardEntries(workspace, job.id, entries, only, noun);
    return EXIT.OK;
  }
  const outcome = await applyEntries(workspace, entries, only);
  saveEntries(workspace, job.id, entries);
  const lines = describeApply(outcome, noun);
  console.log(lines.length > 0 ? lines.join("\n") : "Nothing to apply.");
  return outcome.conflicted.length > 0 ? EXIT.FAILED : EXIT.OK;
}
