// The tools of the MCP server. Each one decodes its arguments with Effect
// Schema, makes one call into the code mode API (src/api.ts), and shapes the
// result: compact structured content (what Claude Code shows the model) and a
// short text. Definitions are sent in every session, so they stay small.

import path from "node:path";
import { Result, Schema } from "effect";
import * as oc from "../api.ts";
import { OpenCodeApiError, type ErrorKind } from "../api.ts";
import { realPathOrResolved } from "../lib/fs.ts";
import { isRecord, type JsonRecord } from "../lib/json.ts";
import { resolveWorkspace } from "../lib/workspace.ts";
import type { CallContext, ToolAnnotations, ToolDefinition, ToolResult } from "./json-rpc.ts";

const MAX_WAIT_ENV = "OPENCODE_MCP_MAX_WAIT";
const DEFAULT_MAX_WAIT_SECONDS = 240;
const LIST_LIMIT = 10;
const USAGE_EXIT = 3;
const FAILED_EXIT = 1;

/** The longest a call blocks, in seconds: OPENCODE_MCP_MAX_WAIT (1 to 3600), else 240. */
function maxWaitSeconds(): number {
  const value = Number(process.env[MAX_WAIT_ENV]);
  return Number.isInteger(value) && value >= 1 && value <= 3600 ? value : DEFAULT_MAX_WAIT_SECONDS;
}

const MAX_WAIT = maxWaitSeconds();
const bounded = (seconds: number): number => Math.min(seconds, MAX_WAIT);

interface Shaped {
  readonly text: string;
  readonly data: JsonRecord;
  /** The call did what it could but its goal failed (an apply that conflicted). */
  readonly isError?: boolean;
}

const ANSWER_STEP = "ask the user (never invent an answer), then run sh \"$CLAUDE_PLUGIN_ROOT/scripts/run.sh\" answer <id> <answer>";

const HINTS = {
  usage: "Fix the arguments and call again.",
  not_found: "Call status without an id to list the jobs.",
  running: "The job still runs: call wait with its id.",
  waiting: `The job waits for input: status shows its questions; ${ANSWER_STEP}.`,
  budget: "A budget stopped it: raise maxCost or the daily budget (/opencode:config).",
  failed: "A companion step failed: read the message; when OpenCode cannot be reached, check it with /opencode:setup.",
  opencode: "OpenCode failed or is not running: check it with /opencode:setup.",
  state: "The plugin state could not be read or written: call again, or run /opencode:setup.",
  git: "A git command failed: check the repository with git status.",
  lock: "Another companion process holds the state lock: call again shortly.",
  timeout: "The job hit its time limit: start it again with a larger timeout or a smaller prompt.",
  size: "The job changed more than its limits allow: narrow the prompt.",
  conflict: "The changes conflict with the workspace: resolve them, or discard the job.",
  verify: "The verify command failed: call result with full: true for its output.",
  permission: `The job waits for a permission: ${ANSWER_STEP}.`,
  capability: "The OpenCode server is too old for this call: update OpenCode (opencode upgrade); /opencode:setup shows the versions.",
  interrupted: "The call was cancelled; a job it started keeps running: call wait with the id in the message.",
  internal: "Unexpected failure: run /opencode:setup, or report it with the message.",
} as const satisfies Record<ErrorKind, string>;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function failure(kind: ErrorKind, exitCode: number, message: string): ToolResult {
  const hint = HINTS[kind];
  return { isError: true, content: [{ type: "text", text: `${kind}: ${message}\n${hint}` }], structuredContent: { error: kind, exitCode, message, hint } };
}

/** The value without the object entries `drop` selects, at any depth. */
function pruned(value: unknown, drop: (key: string, item: unknown) => boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => pruned(item, drop));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]: [string, unknown]) => (drop(key, item) ? [] : [[key, pruned(item, drop)]])));
}

const asRecord = (value: unknown): JsonRecord => (isRecord(value) ? value : {});

const isEmpty = (_key: string, item: unknown): boolean => item === null || item === undefined || (Array.isArray(item) && item.length === 0);

/** The value without null, undefined or empty lists, at any depth. */
const record = (value: object): JsonRecord => asRecord(pruned(value, isEmpty));

/** The tool of each API call that `next` names; `pick("<id>", n)` is apply with `pick: n`. */
const NEXT_TOOLS: Readonly<Record<string, string>> = {
  wait: "wait", status: "status", cancel: "cancel", result: "result", apply: "apply", discard: "discard", pick: "apply",
};
const API_CALL = /^(\w+)\("([^"]*)"(?:, (\d+))?(, \{ full: true \})?\)$/;

/** `next` in tool syntax: `wait("task-1")` is `wait {"id":"task-1"}`; other steps stay as they are. */
function nextCalls(next: ReadonlyArray<string>): string[] {
  return next.map((step) => {
    const [, method = "", id = "", entry, full] = API_CALL.exec(step) ?? [];
    const name = NEXT_TOOLS[method];
    if (!name) return step;
    const args = { id, ...(entry ? { pick: Number(entry) } : {}), ...(full ? { full: true } : {}) };
    return `${name} ${JSON.stringify(args)}`;
  });
}

/** Fields a compact job leaves out; `full` keeps them. */
const DETAIL_KEYS: ReadonlySet<string> = new Set(["workspace", "phase", "createdAt", "completedAt", "tokens", "logFile", "reportFile", "routing", "checkpoints", "time"]);

function jobData(job: oc.JobSummary, full = false): JsonRecord {
  const shown = Object.entries({ ...job, next: nextCalls(job.next) }).filter(([key]) => full || !DETAIL_KEYS.has(key));
  return record(Object.fromEntries(shown));
}

const state = (job: oc.JobSummary): string => (job.done ? "" : job.waiting ? " (waiting for input)" : " (still running)");
const headline = (job: oc.JobSummary): string => `${job.id} ${job.status ?? "unknown"}${state(job)}`;

const summaryShape = (job: oc.JobSummary): Shaped => ({ text: headline(job), data: jobData(job) });

const resultShape = (job: oc.JobResult, full = false): Shaped => ({
  text: `${headline(job)}\n\n${full && job.report !== undefined ? job.report : job.summary}`,
  data: jobData(job, full),
});

const startedShape = (job: oc.StartedJob): Shaped => ({
  text: `${job.id} started`,
  data: record({ id: job.id, status: job.status, next: nextCalls(job.next) }),
});

/** A result without its workspace, which the caller named. */
function plainShape<T extends { readonly workspace?: string }>(text: string, value: T, isError = false): Shaped {
  const { workspace: _, ...rest } = value;
  return { text, data: record(rest), ...(isError ? { isError } : {}) };
}

let projectRoot: Promise<string> | null = null;

/** The workspace of the folder the server runs in (Claude Code starts it in the project). */
const project = (): Promise<string> => (projectRoot ??= resolveWorkspace().then(realPathOrResolved));

const within = (root: string, target: string): boolean => {
  const relative = path.relative(root, realPathOrResolved(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

const outside = (what: string, root: string): OpenCodeApiError =>
  new OpenCodeApiError("usage", `${what} is outside the project ${root}; these tools work only in the project the server runs in.`, USAGE_EXIT);

/** Reject a cwd outside the project. */
async function confine(cwd: string | undefined): Promise<void> {
  if (cwd === undefined) return;
  const root = await project();
  if (!within(root, path.resolve(cwd))) throw outside(`cwd ${cwd}`, root);
}

/** The job `id` names, when it belongs to the project; a job of another workspace is refused. */
async function ownJob(id: string, options: oc.CallOptions): Promise<oc.JobSummary> {
  const job = await oc.status(id, options);
  const root = await project();
  if (!within(root, job.workspace)) throw outside(`Job ${job.id} (${job.workspace})`, root);
  return job;
}

interface Tool {
  readonly definition: () => ToolDefinition;
  readonly call: (args: unknown, context: CallContext) => Promise<ToolResult>;
}

/** JSON Schema words that only restate a default: the safe integer bounds of Int, and open objects. */
const DEFAULT_WORDS: Readonly<Record<string, unknown>> = {
  minimum: Number.MIN_SAFE_INTEGER,
  maximum: Number.MAX_SAFE_INTEGER,
  additionalProperties: true,
};

const restatesDefault = (key: string, item: unknown): boolean => key in DEFAULT_WORDS && DEFAULT_WORDS[key] === item;

const inputSchema = (schema: Schema.Top): JsonRecord => asRecord(pruned(Schema.toJsonSchemaDocument(schema).schema, restatesDefault));

/** Struct fields that decode without services. */
type InputFields = Readonly<Record<string, Schema.Top & { readonly DecodingServices: never }>>;

function tool<const Fields extends InputFields>(
  name: string,
  description: string,
  annotations: ToolAnnotations,
  fields: Fields,
  run: (args: Schema.Struct<Fields>["Type"], context: CallContext) => Promise<Shaped>,
): readonly [string, Tool] {
  const input = Schema.Struct(fields);
  const decode = Schema.decodeUnknownResult(input, { errors: "all", onExcessProperty: "error" });
  return [name, {
    definition: () => ({ name, description, inputSchema: inputSchema(input), annotations }),
    call: async (args, context) => {
      const decoded = decode(args);
      if (Result.isFailure(decoded)) return failure("usage", USAGE_EXIT, `Invalid arguments for ${name}: ${decoded.failure.message}`);
      try {
        const given: unknown = decoded.success;
        await confine(isRecord(given) && typeof given["cwd"] === "string" ? given["cwd"] : undefined);
        const { text, data, isError } = await run(decoded.success, context);
        return { content: [{ type: "text", text }], structuredContent: data, ...(isError ? { isError } : {}) };
      } catch (error) {
        return error instanceof OpenCodeApiError ? failure(error.kind, error.exitCode, error.message) : failure("internal", 1, describe(error));
      }
    },
  }];
}

const optionalText = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }));
const flag = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }));
const seconds = (description: string) => Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description }));
const cwd = Schema.optionalKey(Schema.String);
const JOB_REFERENCE = "Job id or reference";
const jobId = Schema.String.annotate({ description: JOB_REFERENCE });
const jobName = optionalText("Name for @<name> references");
const tags = (description: string) => Schema.optionalKey(Schema.Array(Schema.String).annotate({ description }));
const entryNumbers = Schema.optionalKey(Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({ description: "Fanout or best-of entry numbers" }));
const waitFor = (fallback: number) => seconds(`Seconds to wait (default ${fallback}, max ${MAX_WAIT})`);

const resumeOptions = (resume: string | undefined): Pick<oc.TaskOptions, "resumeJob" | "resumeLast"> =>
  resume === undefined ? {} : resume === "last" ? { resumeLast: true } : { resumeJob: resume };

/** The reviews that run in this server, by job id: cancel stops them here, since their job's pid is the server's. */
const reviews = new Map<string, AbortController>();

const after = (seconds: number): Promise<null> => new Promise((resolve) => setTimeout(() => resolve(null), seconds * 1000).unref());

/**
 * The review's result once it ends within `waitSeconds`, else its job as it
 * runs; the review goes on in this server. A review whose job does not exist
 * within the server's limit (its start still resolves the target or reaches
 * OpenCode) is stopped, so the call never blocks longer than that.
 */
async function review(options: Omit<oc.ReviewOptions, "onJob">, waitSeconds: number, context: CallContext): Promise<Shaped> {
  const own = new AbortController();
  let created: (id: string) => void = () => undefined;
  const job = new Promise<string>((resolve) => {
    created = resolve;
  });
  const running = oc.review({
    ...options,
    onJob: (id) => {
      reviews.set(id, own);
      created(id);
    },
    signal: AbortSignal.any([context.signal, context.shutdown, own.signal]),
  });
  void job.then((id) => running.finally(() => reviews.delete(id)).catch(() => undefined));
  running.catch(() => undefined);
  const ended = await Promise.race([running, after(waitSeconds)]);
  if (ended !== null) return resultShape(ended);
  const outcome = await Promise.race([running, job, after(MAX_WAIT - waitSeconds)]);
  if (outcome === null) {
    own.abort();
    throw new OpenCodeApiError("opencode", `The review did not start within ${MAX_WAIT} s; it was stopped.`, FAILED_EXIT);
  }
  if (typeof outcome !== "string") return resultShape(outcome);
  return resultShape(await oc.wait(outcome, { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), maxWait: 0 }));
}

/** Apply an isolated job, a fanout's or best-of's entries, or one best-of candidate; a conflict is a tool error. */
async function applyChanges(id: string, options: oc.ApplyOptions, pick: number | undefined): Promise<Shaped> {
  if (pick !== undefined && (options.entries !== undefined || options.keep !== undefined)) {
    throw new OpenCodeApiError("usage", "pick takes no entries or keep.", USAGE_EXIT);
  }
  const call: oc.CallOptions = { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), ...(options.signal ? { signal: options.signal } : {}) };
  const applied = pick === undefined ? await oc.apply(id, options) : await oc.pick(id, pick, call);
  const conflicts = applied.conflicts.length > 0 ? `; conflicts: ${applied.conflicts.join(", ")}. ${HINTS.conflict}` : "";
  return plainShape(`${applied.id} ${applied.applied ? "applied" : "not applied"}: ${applied.files.join(", ") || "no files"}${conflicts}`, applied, !applied.applied);
}

const TOOLS: ReadonlyMap<string, Tool> = new Map([
  tool("task", "Start an OpenCode task in a background worker; it may edit files, and verify runs as a shell command. Returns its id, or its result when it ends within wait seconds.", { destructiveHint: true, openWorldHint: true }, {
    prompt: Schema.String.annotate({ description: "What OpenCode should do" }),
    cwd,
    wait: waitFor(0),
    model: optionalText("provider/model or profile"),
    agent: optionalText("OpenCode agent: build, or plan (read-only)"),
    title: optionalText("Short name shown by status"),
    name: jobName,
    tags: tags("Labels for status filters"),
    isolate: flag("Work in a git worktree; then apply or discard it"),
    verify: optionalText("Shell command run in the workspace at the end; it must pass"),
    maxCost: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: "Budget in USD" })),
    resume: optionalText("Finished task whose session to continue, or last"),
    topic: optionalText("Continue the recent session of this topic"),
    cheapFirst: flag("Try the cheap model first; needs verify"),
  }, async ({ prompt, wait = 0, resume, ...options }, { signal }) => {
    if (resume !== undefined && resume !== "last") await ownJob(resume, { ...options, signal });
    const taskOptions: oc.TaskOptions = { ...options, ...resumeOptions(resume), signal };
    return wait > 0 ? resultShape(await oc.run(prompt, { ...taskOptions, maxWait: bounded(wait) })) : startedShape(await oc.task(prompt, taskOptions));
  }),

  tool("wait", "Wait for a job to end; it returns done: false while the job runs, waiting: true when it needs input.", { readOnlyHint: true, openWorldHint: true }, {
    id: jobId,
    cwd,
    wait: waitFor(MAX_WAIT),
  }, async ({ id, wait = MAX_WAIT, ...options }, { signal }) => {
    await ownJob(id, { ...options, signal });
    return resultShape(await oc.wait(id, { ...options, maxWait: bounded(wait), signal }));
  }),

  tool("status", `A job's state, or without id this session's newest jobs (default ${LIST_LIMIT}).`, { readOnlyHint: true }, {
    id: optionalText(`${JOB_REFERENCE}; omit to list jobs`),
    cwd,
    name: optionalText("Only jobs with this name"),
    tags: tags("Only jobs with all these tags"),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "Jobs to list" })),
  }, async ({ id, limit = LIST_LIMIT, ...options }, { signal }) => {
    if (id !== undefined) return summaryShape(await ownJob(id, { ...options, signal }));
    const jobs = await oc.list({ ...options, limit, signal });
    const listed = jobs.map((job) => {
      const { next: _, ...data } = jobData(job);
      return asRecord(pruned(data, (key) => key === "findings"));
    });
    return { text: jobs.map(headline).join("\n") || "No jobs.", data: { jobs: listed } };
  }),

  tool("result", "A finished job's result: a summary, or the full report with full. Without id, the newest finished job.", { readOnlyHint: true }, {
    id: optionalText(JOB_REFERENCE),
    cwd,
    full: flag("Include the full Markdown report"),
  }, async ({ id, full = false, ...options }, { signal }) => {
    if (id !== undefined) await ownJob(id, { ...options, signal });
    return resultShape(await oc.result(id, { ...options, full, signal }), full);
  }),

  tool("cancel", "Cancel a job and the jobs it started; without id, the only active job.", { destructiveHint: true, idempotentHint: true }, {
    id: optionalText(JOB_REFERENCE),
    cwd,
  }, async ({ id, ...options }, { signal }) => {
    if (id !== undefined) await ownJob(id, { ...options, signal });
    const cancelled = await oc.cancel(id, { ...options, signal });
    for (const stopped of [...cancelled.cancelled, ...cancelled.children]) reviews.get(stopped)?.abort();
    const text = cancelled.id ? `cancelled: ${[...cancelled.cancelled, ...cancelled.children].join(", ") || "nothing"}` : "No active job.";
    return { text, data: record(cancelled) };
  }),

  tool("apply", "Apply an isolated job's worktree, or the done entries of a fanout or best-of; pick applies one best-of candidate and drops the rest.", { destructiveHint: true }, {
    id: jobId,
    cwd,
    entries: entryNumbers,
    pick: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "Best-of candidate to apply" })),
    keep: flag("Keep the worktree of an isolated job"),
  }, async ({ id, pick, ...options }, { signal }) => {
    await ownJob(id, { ...options, signal });
    return applyChanges(id, { ...options, signal }, pick);
  }),

  tool("discard", "Remove an isolated job's worktree, or the unapplied entries of a fanout or best-of; their changes are lost.", { destructiveHint: true }, {
    id: jobId,
    cwd,
    entries: entryNumbers,
  }, async ({ id, ...options }, { signal }) => {
    await ownJob(id, { ...options, signal });
    const discarded = await oc.discard(id, { ...options, signal });
    return plainShape(`${discarded.id} discarded: ${discarded.files.join(", ") || "no files"}`, discarded);
  }),

  tool("review", "Review the git changes with OpenCode (it does not edit files) and return the review; a longer review comes back with done: false.", { readOnlyHint: false, destructiveHint: false, openWorldHint: true }, {
    cwd,
    scope: Schema.optionalKey(Schema.Literals(["auto", "working-tree", "branch", "staged"])),
    base: optionalText("Base ref of a branch review"),
    focus: optionalText("One concern to focus on"),
    adversarial: flag("A second model challenges the review"),
    model: optionalText("provider/model or profile"),
    name: jobName,
    tags: tags("Labels for status filters"),
    wait: waitFor(MAX_WAIT),
  }, async ({ wait = MAX_WAIT, ...options }, context) => review(options, bounded(wait), context)),

  tool("cost", "Spend of this project's jobs and of the OpenCode server, and the budget.", { readOnlyHint: true }, {
    cwd,
    days: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "Days back from today" })),
    since: optionalText("First day, YYYY-MM-DD"),
    estimate: optionalText("Estimate this task prompt instead"),
  }, async ({ estimate, ...options }, { signal }) => {
    if (estimate !== undefined) {
      const { data } = await oc.command("costs", ["estimate", "--", estimate], { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), signal });
      const estimated = asRecord(data);
      const price = estimated["costUSD"];
      const model = estimated["model"];
      return { text: `estimate for ${typeof model === "string" ? model : "the default model"}: ${typeof price === "number" ? `$${price.toFixed(4)}` : "no price"}`, data: estimated };
    }
    const report = await oc.cost({ ...options, signal });
    return plainShape(`plugin: $${report.plugin.costUSD.toFixed(4)} in ${report.plugin.jobs} job(s) since ${report.range.from.slice(0, 10)}`, report);
  }),
]);

export const listTools = async (): Promise<ReadonlyArray<ToolDefinition>> => [...TOOLS.values()].map((entry) => entry.definition());

export const callTool = async (name: string, args: unknown, context: CallContext): Promise<ToolResult | null> =>
  TOOLS.get(name)?.call(args, context) ?? null;
