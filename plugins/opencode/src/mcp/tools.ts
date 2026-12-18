// The tools of the MCP server. Each one decodes its arguments with Effect
// Schema, makes one call into the code mode API (src/api.ts), and shapes the
// result: compact structured content (what Claude Code shows the model) and a
// short text. Definitions are sent in every session, so they stay small.

import { Result, Schema } from "effect";
import * as oc from "../api.ts";
import { OpenCodeApiError, type ErrorKind } from "../api.ts";
import { isRecord, type JsonRecord } from "../lib/json.ts";
import type { CallContext, ToolAnnotations, ToolDefinition, ToolResult } from "./json-rpc.ts";

const MAX_WAIT_ENV = "OPENCODE_MCP_MAX_WAIT";
const DEFAULT_MAX_WAIT_SECONDS = 240;
const LIST_LIMIT = 10;
const USAGE_EXIT = 3;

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
}

const HINTS = {
  usage: "Fix the arguments and call again.",
  not_found: "Call status without an id to list the jobs.",
  running: "The job still runs: call wait with its id.",
  waiting: "The job waits for an answer: status shows the questions; answer with /opencode:answer.",
  budget: "A budget stopped it: raise maxCost or the daily budget (/opencode:config).",
  failed: "OpenCode unreachable: check it with /opencode:setup. A failed job: call result with full: true.",
  opencode: "OpenCode failed or is not running: check it with /opencode:setup.",
  state: "The plugin state could not be read or written: call again, or run /opencode:setup.",
  git: "A git command failed: check the repository with git status.",
  lock: "Another companion process holds the state lock: call again shortly.",
  timeout: "The job hit its time limit: start it again with a larger timeout or a smaller prompt.",
  size: "The job changed more than its limits allow: narrow the prompt.",
  conflict: "The changes conflict with the workspace: resolve them, or discard the job.",
  verify: "The verify command failed: call result with full: true for its output.",
  permission: "The job needs a permission: answer it with /opencode:answer.",
  capability: "The OpenCode server is too old for this call: update OpenCode (opencode upgrade); /opencode:setup shows the versions.",
  interrupted: "The call was cancelled; a started job keeps running: call wait with its id.",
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

/** The tool and arguments of each API call that `next` names. */
const NEXT_TOOLS: Readonly<Record<string, readonly [string, JsonRecord]>> = {
  wait: ["wait", {}],
  status: ["status", {}],
  cancel: ["cancel", {}],
  result: ["result", {}],
  apply: ["changes", { action: "apply" }],
  discard: ["changes", { action: "discard" }],
  pick: ["changes", { action: "pick" }],
};
const API_CALL = /^(\w+)\("([^"]*)"(?:, (\d+))?(, \{ full: true \})?\)$/;

/** `next` in tool syntax: `wait("task-1")` is `wait {"id":"task-1"}`; other steps stay as they are. */
function nextCalls(next: ReadonlyArray<string>): string[] {
  return next.map((step) => {
    const [, method = "", id = "", entry, full] = API_CALL.exec(step) ?? [];
    const target = NEXT_TOOLS[method];
    if (!target) return step;
    const [name, extra] = target;
    const args = { id, ...extra, ...(entry ? { entries: [Number(entry)] } : {}), ...(full ? { full: true } : {}) };
    return `${name} ${JSON.stringify(args)}`;
  });
}

/** Fields a compact job leaves out; `full` keeps them. */
const DETAIL_KEYS: ReadonlySet<string> = new Set(["workspace", "phase", "createdAt", "completedAt", "tokens", "logFile", "reportFile"]);

function jobData(job: oc.JobSummary, full = false): JsonRecord {
  const shown = Object.entries({ ...job, next: nextCalls(job.next) }).filter(([key]) => full || !DETAIL_KEYS.has(key));
  return record(Object.fromEntries(shown));
}

const headline = (job: oc.JobSummary): string => `${job.id} ${job.status ?? "unknown"}${job.done ? "" : " (still running)"}`;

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
function plainShape<T extends { readonly workspace?: string }>(text: string, value: T): Shaped {
  const { workspace: _, ...rest } = value;
  return { text, data: record(rest) };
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
        const { text, data } = await run(decoded.success, context);
        return { content: [{ type: "text", text }], structuredContent: data };
      } catch (error) {
        return error instanceof OpenCodeApiError ? failure(error.kind, error.exitCode, error.message) : failure("internal", 1, describe(error));
      }
    },
  }];
}

const optionalText = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }));
const flag = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }));
const seconds = (description: string) => Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description }));
const cwd = optionalText("Repository folder (default: the project)");
const JOB_REFERENCE = "Job id, unique prefix, last, @failed, @running, @latest-<type> or @<name>";
const jobId = Schema.String.annotate({ description: JOB_REFERENCE });
const jobName = optionalText("Job name for @<name> references");
const tags = (description: string) => Schema.optionalKey(Schema.Array(Schema.String).annotate({ description }));
const waitFor = (fallback: number) => seconds(`Seconds to wait for the end (default ${fallback}, at most ${MAX_WAIT})`);

const resumeOptions = (resume: string | undefined): Pick<oc.TaskOptions, "resumeJob" | "resumeLast"> =>
  resume === undefined ? {} : resume === "last" ? { resumeLast: true } : { resumeJob: resume };

/** The review's result once it ends within `waitSeconds`, else the job as it runs; the review goes on in this server. */
async function review(options: Omit<oc.ReviewOptions, "onJob">, waitSeconds: number, context: CallContext): Promise<Shaped> {
  let started: (id: string) => void = () => undefined;
  const job = new Promise<string>((resolve) => {
    started = resolve;
  });
  const running = oc.review({ ...options, onJob: (id) => started(id), signal: AbortSignal.any([context.signal, context.shutdown]) });
  running.catch(() => undefined);
  const deadline = new Promise<void>((resolve) => setTimeout(resolve, waitSeconds * 1000).unref());
  const outcome = await Promise.race([running, deadline.then(() => job)]);
  if (typeof outcome !== "string") return resultShape(outcome);
  return resultShape(await oc.wait(outcome, { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), maxWait: 0 }));
}

const TOOLS: ReadonlyMap<string, Tool> = new Map([
  tool("task", "Start an OpenCode task in a background worker. Returns its id, or its result when it ends within wait seconds.", { openWorldHint: true }, {
    prompt: Schema.String.annotate({ description: "What OpenCode should do" }),
    cwd,
    wait: waitFor(0),
    model: optionalText("provider/model or a profile name"),
    agent: optionalText("OpenCode agent, such as build or plan (read-only)"),
    title: optionalText("Short name shown by status"),
    name: jobName,
    tags: tags("Labels that status can filter by"),
    isolate: flag("Work in a git worktree; then apply or discard it with changes"),
    verify: optionalText("Shell command that must pass at the end"),
    maxCost: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: "Budget in USD" })),
    resume: optionalText("Continue a finished task's session: its id, or last"),
  }, async ({ prompt, wait = 0, resume, ...options }, { signal }) => {
    const taskOptions: oc.TaskOptions = { ...options, ...resumeOptions(resume), signal };
    return wait > 0 ? resultShape(await oc.run(prompt, { ...taskOptions, maxWait: bounded(wait) })) : startedShape(await oc.task(prompt, taskOptions));
  }),

  tool("wait", "Wait for a job to end; a job that still runs comes back with done: false.", { readOnlyHint: true, openWorldHint: true }, {
    id: jobId,
    cwd,
    wait: waitFor(MAX_WAIT),
  }, async ({ id, wait = MAX_WAIT, ...options }, { signal }) => resultShape(await oc.wait(id, { ...options, maxWait: bounded(wait), signal }))),

  tool("status", `A job's state, or without id the newest jobs (default ${LIST_LIMIT}).`, { readOnlyHint: true }, {
    id: optionalText(`${JOB_REFERENCE}; omit to list jobs`),
    cwd,
    all: flag("List every session's jobs in every workspace"),
    name: optionalText("List only jobs with this name"),
    tags: tags("List only jobs with all these tags"),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "Jobs to list" })),
  }, async ({ id, all, limit = LIST_LIMIT, ...options }, { signal }) => {
    if (id !== undefined) return summaryShape(await oc.status(id, { ...options, signal }));
    const jobs = await oc.list({ ...options, ...(all === undefined ? {} : { all }), limit, signal });
    const listed = jobs.map((job) => {
      const { next: _, ...data } = jobData(job);
      return data;
    });
    return { text: jobs.map(headline).join("\n") || "No jobs.", data: { jobs: listed } };
  }),

  tool("result", "A finished job's result: a summary, or the full report with full. Without id, the newest finished job.", { readOnlyHint: true }, {
    id: optionalText(JOB_REFERENCE),
    cwd,
    full: flag("Include the full Markdown report"),
  }, async ({ id, full = false, ...options }, { signal }) => resultShape(await oc.result(id, { ...options, full, signal }), full)),

  tool("cancel", "Cancel a job and the jobs it started; without id, the only active job.", { destructiveHint: true, idempotentHint: true }, {
    id: optionalText(JOB_REFERENCE),
    cwd,
  }, async ({ id, ...options }, { signal }) => {
    const cancelled = await oc.cancel(id, { ...options, signal });
    const text = cancelled.id ? `cancelled: ${[...cancelled.cancelled, ...cancelled.children].join(", ") || "nothing"}` : "No active job.";
    return { text, data: record(cancelled) };
  }),

  tool("changes", "Apply or discard the worktree of an isolated job, fanout or best-of; pick applies one best-of entry and removes the rest.", { destructiveHint: true }, {
    id: jobId,
    action: Schema.Literals(["apply", "discard", "pick"]),
    cwd,
    entries: Schema.optionalKey(Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({ description: "Fanout or best-of entry numbers; pick takes one" })),
    keep: flag("apply: keep the worktree"),
  }, async ({ id, action, entries, keep, ...options }, { signal }) => {
    const call = { ...options, signal };
    if (action === "discard") {
      const discarded = await oc.discard(id, { ...call, ...(entries ? { entries } : {}) });
      return plainShape(`${discarded.id} discarded: ${discarded.files.join(", ") || "no files"}`, discarded);
    }
    if (action === "pick" && entries?.length !== 1) throw new OpenCodeApiError("usage", "pick needs one entry number: entries: [n].", USAGE_EXIT);
    const applied = action === "pick" && entries?.[0] !== undefined
      ? await oc.pick(id, entries[0], call)
      : await oc.apply(id, { ...call, ...(entries ? { entries } : {}), ...(keep === undefined ? {} : { keep }) });
    const conflicts = applied.conflicts.length > 0 ? `; conflicts: ${applied.conflicts.join(", ")}` : "";
    return plainShape(`${applied.id} ${applied.applied ? "applied" : "not applied"}: ${applied.files.join(", ") || "no files"}${conflicts}`, applied);
  }),

  tool("review", "Run a read-only OpenCode code review of the git changes and return it; a longer review comes back with done: false.", { readOnlyHint: false, destructiveHint: false, openWorldHint: true }, {
    cwd,
    scope: Schema.optionalKey(Schema.Literals(["auto", "working-tree", "branch", "staged"])),
    base: optionalText("Base ref of a branch review"),
    focus: optionalText("One concern to focus on"),
    adversarial: flag("A second model challenges the review"),
    model: optionalText("provider/model or a profile name"),
    name: jobName,
    tags: tags("Labels that status can filter by"),
    wait: waitFor(MAX_WAIT),
  }, async ({ wait = MAX_WAIT, ...options }, context) => review(options, bounded(wait), context)),

  tool("cost", "Spend of the plugin's jobs and of the OpenCode server, and the budget.", { readOnlyHint: true }, {
    cwd,
    days: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "Days back from today" })),
    since: optionalText("First day, YYYY-MM-DD"),
    all: flag("Every workspace"),
  }, async (options, { signal }) => {
    const report = await oc.cost({ ...options, signal });
    return plainShape(`plugin: $${report.plugin.costUSD.toFixed(4)} in ${report.plugin.jobs} job(s) since ${report.range.from.slice(0, 10)}`, report);
  }),
]);

export const listTools = async (): Promise<ReadonlyArray<ToolDefinition>> => [...TOOLS.values()].map((entry) => entry.definition());

export const callTool = async (name: string, args: unknown, context: CallContext): Promise<ToolResult | null> =>
  TOOLS.get(name)?.call(args, context) ?? null;
