import { entryCommandName } from "../lib/command-name.ts";
import type { ExitCode } from "../lib/errors.ts";
import { runCommand } from "./runtime.ts";

type Run = (argv: ReadonlyArray<string>) => Promise<ExitCode>;

/**
 * Subcommands implemented with Effect. The companion sends these here. Each
 * module exports its program and the Layer of the services it uses, and is
 * loaded on demand, so a call loads only its own code.
 */
export const CORE_COMMANDS = {
  setup: async (argv) => {
    const { setup, layer } = await import("./commands/setup.ts");
    return runCommand("setup", setup(argv), layer);
  },
  status: async (argv) => {
    const { status, layer } = await import("./commands/status.ts");
    return runCommand("status", status(argv), layer);
  },
  // run and followup run task too; messages name the subcommand that was called.
  task: async (argv) => {
    const { task, layer } = await import("./commands/task.ts");
    return runCommand(entryCommandName(), task(argv), layer);
  },
  "task-worker": async (argv) => {
    const { taskWorker, layer } = await import("./commands/task-worker.ts");
    return runCommand("task-worker", taskWorker(argv), layer);
  },
  "task-resume-candidate": async (argv) => {
    const { taskResumeCandidate, layer } = await import("./commands/task-resume-candidate.ts");
    return runCommand("task-resume-candidate", taskResumeCandidate(argv), layer);
  },
  cost: async (argv) => {
    const { cost, layer } = await import("./commands/cost.ts");
    return runCommand("cost", cost(argv), layer);
  },
  run: async (argv) => {
    const { run, layer } = await import("./commands/run.ts");
    return runCommand(entryCommandName(), run(argv), layer);
  },
  result: async (argv) => {
    const { result, layer } = await import("./commands/result.ts");
    return runCommand("result", result(argv), layer);
  },
  "wait-and-result": async (argv) => {
    const { waitAndResult, layer } = await import("./commands/wait-and-result.ts");
    return runCommand("wait-and-result", waitAndResult(argv), layer);
  },
  review: async (argv) => {
    const { review, layer } = await import("./commands/review.ts");
    return runCommand("review", review(argv), layer);
  },
  cancel: async (argv) => {
    const { cancel, layer } = await import("./commands/cancel.ts");
    return runCommand("cancel", cancel(argv), layer);
  },
  config: async (argv) => {
    const { config, layer } = await import("./commands/config.ts");
    return runCommand("config", config(argv), layer);
  },
  models: async (argv) => {
    const { models, layer } = await import("./commands/models.ts");
    return runCommand("models", models(argv), layer);
  },
  heal: async (argv) => {
    const { heal, layer } = await import("./commands/heal.ts");
    return runCommand("heal", heal(argv), layer);
  },
  doctor: async (argv) => {
    const { doctor, layer } = await import("./commands/doctor.ts");
    return runCommand("doctor", doctor(argv), layer);
  },
  daemon: async (argv) => {
    const { daemon, layer } = await import("./commands/daemon.ts");
    return runCommand("daemon", daemon(argv), layer);
  },
  pool: async (argv) => {
    const { pool, layer } = await import("./commands/pool.ts");
    return runCommand("pool", pool(argv), layer);
  },
  policy: async (argv) => {
    const { policy, layer } = await import("./commands/policy.ts");
    return runCommand("policy", policy(argv), layer);
  },
  prune: async (argv) => {
    const { prune, layer } = await import("./commands/prune.ts");
    return runCommand("prune", prune(argv), layer);
  },
  apply: async (argv) => {
    const { apply, layer } = await import("./commands/apply.ts");
    return runCommand("apply", apply(argv), layer);
  },
  discard: async (argv) => {
    const { discard, layer } = await import("./commands/discard.ts");
    return runCommand("discard", discard(argv), layer);
  },
  undo: async (argv) => {
    const { undo, layer } = await import("./commands/undo.ts");
    return runCommand("undo", undo(argv), layer);
  },
  "verify-related": async (argv) => {
    const { verifyRelated, layer } = await import("./commands/verify-related.ts");
    return runCommand("verify-related", verifyRelated(argv), layer);
  },
  approve: async (argv) => {
    const { approve, layer } = await import("./commands/approve.ts");
    return runCommand("approve", approve(argv), layer);
  },
  fanout: async (argv) => {
    const { fanout, layer } = await import("./commands/fanout.ts");
    return runCommand("fanout", fanout(argv), layer);
  },
  "best-of": async (argv) => {
    const { bestOf, layer } = await import("./commands/best-of.ts");
    return runCommand("best-of", bestOf(argv), layer);
  },
  queue: async (argv) => {
    const { queue, layer } = await import("./commands/queue.ts");
    return runCommand("queue", queue(argv), layer);
  },
  followup: async (argv) => {
    const { followup, layer } = await import("./commands/followup.ts");
    return runCommand("followup", followup(argv), layer);
  },
  history: async (argv) => {
    const { history, layer } = await import("./commands/history.ts");
    return runCommand("history", history(argv), layer);
  },
  statusline: async (argv) => {
    const { statusline, layer } = await import("./commands/statusline.ts");
    return runCommand("statusline", statusline(argv), layer);
  },
  "sync-rules": async (argv) => {
    const { syncRules, layer } = await import("./commands/sync-rules.ts");
    return runCommand("sync-rules", syncRules(argv), layer);
  },
  costs: async (argv) => {
    const { costs, layer } = await import("./commands/costs.ts");
    return runCommand("costs", costs(argv), layer);
  },
  route: async (argv) => {
    const { route, layer } = await import("./commands/route.ts");
    return runCommand("route", route(argv), layer);
  },
  answer: async (argv) => {
    const { answer, layer } = await import("./commands/answer.ts");
    return runCommand("answer", answer(argv), layer);
  },
  "fanout-split": async (argv) => {
    const { fanoutSplit, layer } = await import("./commands/fanout-split.ts");
    return runCommand("fanout-split", fanoutSplit(argv), layer);
  },
  flow: async (argv) => {
    const { flow, layer } = await import("./commands/flow.ts");
    return runCommand("flow", flow(argv), layer);
  },
  judge: async (argv) => {
    const { judge, layer } = await import("./commands/judge.ts");
    return runCommand("judge", judge(argv), layer);
  },
  tdd: async (argv) => {
    const { tdd, layer } = await import("./commands/tdd.ts");
    return runCommand("tdd", tdd(argv), layer);
  },
  dashboard: async (argv) => {
    const { dashboard, layer } = await import("./commands/dashboard.ts");
    return runCommand("dashboard", dashboard(argv), layer);
  },
  diff: async (argv) => {
    const { diff, layer } = await import("./commands/diff.ts");
    return runCommand("diff", diff(argv), layer);
  },
  open: async (argv) => {
    const { open, layer } = await import("./commands/open.ts");
    return runCommand("open", open(argv), layer);
  },
  "save-recipe": async (argv) => {
    const { saveRecipe, layer } = await import("./commands/save-recipe.ts");
    return runCommand("save-recipe", saveRecipe(argv), layer);
  },
  selftest: async (argv) => {
    const { selftest, layer } = await import("./commands/selftest.ts");
    return runCommand("selftest", selftest(argv), layer);
  },
  update: async (argv) => {
    const { update, layer } = await import("./commands/update.ts");
    return runCommand("update", update(argv), layer);
  },
  "agent-result": async (argv) => {
    const { agentResultCommand, layer } = await import("./commands/agent-result.ts");
    return runCommand("agent-result", agentResultCommand(argv), layer);
  },
  issue: async (argv) => {
    const { issue, layer } = await import("./commands/issue.ts");
    return runCommand("issue", issue(argv), layer);
  },
  "fix-ci": async (argv) => {
    const { fixCi, layer } = await import("./commands/fix-ci.ts");
    return runCommand("fix-ci", fixCi(argv), layer);
  },
  "open-pr": async (argv) => {
    const { openPr, layer } = await import("./commands/open-pr.ts");
    return runCommand("open-pr", openPr(argv), layer);
  },
  schedule: async (argv) => {
    const { schedule, layer } = await import("./commands/schedule.ts");
    return runCommand("schedule", schedule(argv), layer);
  },
} as const satisfies Record<string, Run>;

export type CoreCommand = keyof typeof CORE_COMMANDS;

export function runCoreCommand(name: CoreCommand, argv: ReadonlyArray<string>): Promise<ExitCode> {
  return CORE_COMMANDS[name](argv);
}
