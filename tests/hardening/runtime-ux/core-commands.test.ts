import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { Effect, Exit, type Layer } from "effect";
import { TestClock } from "effect/testing";
import { syncRules, planSync, describeSync } from "../../../plugins/opencode/src/core/commands/sync-rules.ts";
import {
  formatStatusline, inputDirectory, readStatusInput, statuslineWith, summarize, STDIN_WAIT, type StatusInputStream,
} from "../../../plugins/opencode/src/core/commands/statusline.ts";
import { answer } from "../../../plugins/opencode/src/core/commands/answer.ts";
import { formItem, permissionItem } from "../../../plugins/opencode/src/lib/inbox.ts";
import type { InboxItem } from "../../../plugins/opencode/src/core/domain/inbox.ts";
import { prune } from "../../../plugins/opencode/src/core/commands/prune.ts";
import { exitCodeOf, type CompanionFailure } from "../../../plugins/opencode/src/core/errors.ts";
import { GLOBAL_SCOPE } from "../../../plugins/opencode/src/core/domain/config.ts";
import { BLOCK_END, BLOCK_START } from "../../../plugins/opencode/src/lib/rules-sync.ts";
import type { AuditEntry } from "../../../plugins/opencode/src/core/domain/audit.ts";
import { job, makeWorld, run, WORKSPACE, type TestServices } from "../../core/fakes.ts";
import { jsonField } from "../../support.ts";
import { tmp } from "./helpers.ts";

const parseJson = (text: string): unknown => JSON.parse(text);

const failure = async (program: Effect.Effect<unknown, CompanionFailure, TestServices>, layer: Layer.Layer<TestServices>) => {
  const { value } = await run(Effect.exit(program), layer);
  const error = Exit.findErrorOption(value);
  assert.equal(error._tag, "Some", "the command should fail");
  return error._tag === "Some" ? { code: exitCodeOf(error.value), message: error.value.message } : { code: -1, message: "" };
};

const write = (dir: string, name: string, text: string) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

describe("sync-rules command", () => {
  const { layer } = makeWorld();
  const go = (ws: string, ...args: string[]) => run(syncRules(["--cwd", ws, ...args]), layer);

  it("creates AGENTS.md from CLAUDE.md, then reports it up to date and exits 0", async (t) => {
    const ws = tmp(t, "sync");
    write(ws, "CLAUDE.md", "rule one");
    const created = await go(ws);
    assert.equal(created.value, 0);
    assert.deepEqual(created.stdout, ["Created AGENTS.md with the rules from CLAUDE.md."]);
    const text = fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8");
    assert.ok(text.startsWith(BLOCK_START) && text.trimEnd().endsWith(BLOCK_END));
    assert.deepEqual((await go(ws)).stdout, ["AGENTS.md is already up to date from CLAUDE.md."]);
  });

  it("adds the block after existing text, then updates it in place", async (t) => {
    const ws = tmp(t, "sync-add");
    write(ws, "CLAUDE.md", "one");
    write(ws, "AGENTS.md", "# mine\n");
    assert.deepEqual((await go(ws)).stdout, ["Added the managed rules block from CLAUDE.md to the end of AGENTS.md."]);
    write(ws, "CLAUDE.md", "two");
    assert.deepEqual((await go(ws)).stdout, ["Updated the managed rules block in AGENTS.md from CLAUDE.md."]);
    const text = fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8");
    assert.ok(text.startsWith("# mine\n"));
    assert.ok(text.includes("two") && !text.includes("one"));
  });

  it("--check exits 1 and writes nothing when out of date, and 0 when current", async (t) => {
    const ws = tmp(t, "sync-check");
    write(ws, "CLAUDE.md", "one");
    const stale = await go(ws, "--check");
    assert.equal(stale.value, 1);
    assert.deepEqual(stale.stdout, ["AGENTS.md is out of date from CLAUDE.md; run sync-rules to update it."]);
    assert.equal(fs.existsSync(path.join(ws, "AGENTS.md")), false);
    await go(ws);
    const current = await go(ws, "--check");
    assert.equal(current.value, 0);
    assert.deepEqual(current.stdout, ["AGENTS.md is up to date from CLAUDE.md."]);
  });

  it("--dry-run prints the new text and writes nothing", async (t) => {
    const ws = tmp(t, "sync-dry");
    write(ws, "CLAUDE.md", "one");
    const out = await go(ws, "--dry-run");
    assert.equal(out.value, 0);
    assert.ok(out.stdout.join("\n").includes(BLOCK_START));
    assert.equal(fs.existsSync(path.join(ws, "AGENTS.md")), false);
  });

  it("--json reports the target, sources and what happened", async (t) => {
    const ws = tmp(t, "sync-json");
    write(ws, "CLAUDE.md", "one");
    write(ws, ".claude/CLAUDE.md", "two");
    const out = await go(ws, "--json");
    assert.deepEqual(parseJson(out.stdout.join("")), {
      target: "AGENTS.md", sources: ["CLAUDE.md", ".claude/CLAUDE.md"], outcome: "created", written: true, upToDate: false,
    });
    const check = await go(ws, "--json", "--check");
    assert.deepEqual(parseJson(check.stdout.join("")), { target: "AGENTS.md", sources: ["CLAUDE.md", ".claude/CLAUDE.md"], outcome: "unchanged", written: false, upToDate: true });
  });

  it("--remove drops the block, deletes a file that only held it, and keeps other text", async (t) => {
    const ws = tmp(t, "sync-remove");
    write(ws, "CLAUDE.md", "one");
    await go(ws);
    assert.deepEqual((await go(ws, "--remove")).stdout, ["Removed the managed rules block from AGENTS.md."]);
    assert.equal(fs.existsSync(path.join(ws, "AGENTS.md")), false);
    write(ws, "AGENTS.md", "keep me\n");
    await go(ws);
    await go(ws, "--remove");
    assert.equal(fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8"), "keep me\n");
    assert.deepEqual((await go(ws, "--remove")).stdout, ["AGENTS.md has no managed rules block."]);
  });

  it("--remove on a missing target changes nothing", async (t) => {
    const ws = tmp(t, "sync-remove-missing");
    const out = await go(ws, "--remove");
    assert.equal(out.value, 0);
    assert.deepEqual(out.stdout, ["AGENTS.md has no managed rules block."]);
  });

  it("--remove --check is a usage error", async (t) => {
    const ws = tmp(t, "sync-both");
    const error = await failure(syncRules(["--cwd", ws, "--check", "--remove"]), layer);
    assert.equal(error.code, 3);
    assert.equal(error.message, "Use either --check or --remove, not both.");
  });

  it("no rules is a not-found error (exit 4) that names the sources", async (t) => {
    const ws = tmp(t, "sync-none");
    const error = await failure(syncRules(["--cwd", ws]), layer);
    assert.equal(error.code, 4);
    assert.match(error.message, /No rules found: none of CLAUDE\.md, \.claude\/CLAUDE\.md exists/);
    write(ws, "CLAUDE.md", "   \n");
    assert.equal((await failure(syncRules(["--cwd", ws]), layer)).code, 4);
  });

  it("a target or source outside the workspace, or a source that is the target, is a usage error", async (t) => {
    const ws = tmp(t, "sync-bad");
    write(ws, "CLAUDE.md", "x");
    const target = await failure(syncRules(["--cwd", ws, "--target", "../x.md"]), layer);
    assert.equal(target.code, 3);
    assert.match(target.message, /^--target \.\.\/x\.md is outside the workspace/);
    const source = await failure(syncRules(["--cwd", ws, "--source", "../y.md"]), layer);
    assert.match(source.message, /^--source \.\.\/y\.md is outside the workspace/);
    const same = await failure(syncRules(["--cwd", ws, "--source", "AGENTS.md"]), layer);
    assert.equal(same.code, 3);
    assert.equal(same.message, "--source AGENTS.md is the target file.");
  });

  it("uses a custom target and several --source files", async (t) => {
    const ws = tmp(t, "sync-custom");
    write(ws, "a.md", "A");
    write(ws, "b.md", "B");
    const out = await go(ws, "--target", "rules/OUT.md", "--source", "a.md", "--source", "b.md");
    assert.deepEqual(out.stdout, ["Created rules/OUT.md with the rules from a.md, b.md."]);
    assert.ok(fs.readFileSync(path.join(ws, "rules", "OUT.md"), "utf8").includes("<!-- source: b.md -->"));
  });

  it("a write failure is a failed command, not a crash", async (t) => {
    const ws = tmp(t, "sync-eisdir");
    write(ws, "CLAUDE.md", "x");
    fs.mkdirSync(path.join(ws, "AGENTS.md"));
    const error = await failure(syncRules(["--cwd", ws]), layer);
    assert.ok(error.code !== 0);
  });

  it("planSync and describeSync cover every outcome", () => {
    const rules = [{ source: "CLAUDE.md", text: "x" }];
    assert.equal(planSync(null, rules).outcome, "created");
    assert.equal(planSync("own\n", rules).outcome, "added");
    const first = planSync(null, rules).next ?? "";
    assert.equal(planSync(first, rules).outcome, "unchanged");
    assert.equal(planSync(first, [{ source: "CLAUDE.md", text: "y" }]).outcome, "updated");
    assert.deepEqual(planSync(null, null), { next: null, outcome: "no-block" });
    assert.equal(planSync(first, null).outcome, "removed");
    assert.equal(planSync("plain", null).outcome, "no-block");
    const base = { target: "T", sources: [] as string[] };
    assert.equal(describeSync({ ...base, outcome: "created" }, false), "Created T with the rules.");
    assert.equal(describeSync({ ...base, outcome: "unchanged" }, true), "T is up to date.");
    assert.equal(describeSync({ ...base, outcome: "removed" }, true), "T is out of date; run sync-rules to update it.");
  });
});

describe("formatStatusline", () => {
  const today = (jobs: number, failed: number, costUSD: number) => ({ jobs, failed, costUSD });

  for (const [name, view, expected] of [
    ["idle without jobs today", { running: 0, today: today(0, 0, 0), dailyBudgetUSD: null }, "OpenCode: idle"],
    ["running without jobs today", { running: 2, today: today(0, 0, 0), dailyBudgetUSD: 5 }, "OpenCode: 2 running"],
    ["stale count", { running: 1, stale: 2, today: today(0, 0, 0), dailyBudgetUSD: null }, "OpenCode: 1 running, 2 stale"],
    ["idle with stale jobs", { running: 0, stale: 1, today: today(0, 0, 0), dailyBudgetUSD: null }, "OpenCode: idle, 1 stale"],
    ["spend without a budget", { running: 0, today: today(2, 0, 1.234), dailyBudgetUSD: null }, "OpenCode: idle | today $1.23 (2 jobs)"],
    ["spend against a budget", { running: 1, today: today(1, 0, 0.5), dailyBudgetUSD: 2 }, "OpenCode: 1 running | today $0.50/$2.00 (1 job)"],
    ["failed jobs", { running: 0, today: today(3, 2, 0), dailyBudgetUSD: null }, "OpenCode: idle | today $0.00 (3 jobs, 2 failed)"],
    ["a tiny cost", { running: 0, today: today(1, 0, 0.001), dailyBudgetUSD: 0.004 }, "OpenCode: idle | today <$0.01/<$0.01 (1 job)"],
    ["a zero budget", { running: 0, today: today(1, 0, 0), dailyBudgetUSD: 0 }, "OpenCode: idle | today $0.00/$0.00 (1 job)"],
  ] as const) {
    it(name, () => {
      assert.equal(formatStatusline(view), expected);
    });
  }
});

describe("statusline input", () => {
  const stream = (isTTY?: boolean): PassThrough & StatusInputStream => Object.assign(new PassThrough(), isTTY === undefined ? {} : { isTTY });

  it("a terminal gives no input and is never read", async () => {
    const { layer } = makeWorld();
    const tty = stream(true);
    let read = false;
    tty.on("data", () => { read = true; });
    assert.equal((await run(readStatusInput(tty), layer)).value, null);
    assert.equal(read, false);
  });

  it("empty and whitespace input is none; input that arrives in chunks is joined", async () => {
    const { layer } = makeWorld();
    const empty = stream();
    empty.end("   \n");
    assert.equal((await run(readStatusInput(empty), layer)).value, null);
    const chunks = stream();
    chunks.write('{"cwd":');
    chunks.end('"/c"}');
    assert.deepEqual((await run(readStatusInput(chunks), layer)).value, { cwd: "/c" });
  });

  it("a stream error ends the wait with what arrived", async () => {
    const { layer } = makeWorld();
    const broken = stream();
    broken.write('{"cwd":"/e"}');
    const result = run(readStatusInput(broken), layer, Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve))).pipe(Effect.andThen(Effect.sync(() => broken.emit("error", new Error("boom"))))));
    assert.deepEqual((await result).value, { cwd: "/e" });
  });

  it("a stream that never sends anything gives none after the wait, not before", async () => {
    const { layer } = makeWorld();
    const silent = stream();
    const result = await run(readStatusInput(silent), layer, TestClock.adjust(STDIN_WAIT));
    assert.equal(result.value, null);
    assert.equal(silent.destroyed, true);
  });

  it("does not finish before the wait when the stream is still open", async () => {
    const { layer } = makeWorld();
    const open = stream();
    open.write('{"cwd":"/o"}');
    const result = await run(readStatusInput(open), layer, TestClock.adjust("299 millis").pipe(Effect.andThen(Effect.sync(() => assert.equal(open.destroyed, false))), Effect.andThen(TestClock.adjust("1 millis"))));
    assert.deepEqual(result.value, { cwd: "/o" });
  });

  it("stops listening when it is done", async () => {
    const { layer } = makeWorld();
    const done = stream();
    done.end("{}");
    await run(readStatusInput(done), layer);
    assert.equal(done.listenerCount("data"), 0);
    assert.equal(done.listenerCount("end"), 0);
  });

  it("inputDirectory ignores non-objects and non-strings", () => {
    assert.equal(inputDirectory("x"), undefined);
    assert.equal(inputDirectory({ workspace: null, cwd: "/z" }), "/z");
    assert.equal(inputDirectory({ cwd: 4 }), undefined);
    assert.equal(inputDirectory({}), undefined);
  });
});

describe("statusline command", () => {
  const OTHER = "/work/other";
  const NOW = new Date(2026, 2, 1, 15, 0, 0).getTime();
  const at = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.andThen(TestClock.setTime(NOW), program);
  const entry = (fields: Partial<AuditEntry> & Pick<AuditEntry, "ts" | "workspace">): AuditEntry => ({
    jobId: "task-1", type: "task", model: null, agent: null, outcome: "completed", costUSD: 0, tokens: null, steps: null, files: [],
    durationMs: null, opencodeSessionId: null, ...fields,
  });
  const MORNING = new Date(2026, 2, 1, 8, 0, 0).toISOString();

  it("a job without a pid counts as running, and finished jobs are not counted", async () => {
    const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [job({ id: "a", status: "running" }), job({ id: "b", status: "completed", pid: 1 }), job({ id: "c", status: "waiting-input", pid: 2 })] } }, alivePids: [2] });
    const { value } = await run(at(summarize(WORKSPACE, false)), layer);
    assert.equal(value.running, 2);
    assert.equal(value.stale, 0);
  });

  it("a workspace without state has no jobs, and without audit the day is empty", async () => {
    const { layer } = makeWorld();
    const { value } = await run(at(summarize(WORKSPACE, false)), layer);
    assert.deepEqual(value.today, { jobs: 0, failed: 0, costUSD: 0 });
    assert.equal(value.running, 0);
    assert.equal(value.dailyBudgetUSD, null);
  });

  it("a workspace budget that is not a number falls back to the global one", async () => {
    const { layer } = makeWorld({ scopes: { [WORKSPACE]: { budgets: { dailyUSD: "lots" } } }, settings: { [GLOBAL_SCOPE]: { budgets: { dailyUSD: 4 } } } });
    assert.equal((await run(at(summarize(WORKSPACE, false)), layer)).value.dailyBudgetUSD, 4);
  });

  it("--all ignores the workspace's own budget", async () => {
    const { layer } = makeWorld({ settings: { [GLOBAL_SCOPE]: { budgets: { dailyUSD: 4 } }, [WORKSPACE]: { budgets: { dailyUSD: 1 } } } });
    assert.equal((await run(at(summarize(WORKSPACE, true)), layer)).value.dailyBudgetUSD, 4);
  });

  it("falls back to the current workspace when the input folder cannot be resolved", async () => {
    const { layer } = makeWorld({ audit: [entry({ ts: MORNING, workspace: WORKSPACE })] });
    const out = await run(at(statuslineWith(["--json"], Effect.succeed({ cwd: "/work/missing" }))), layer);
    assert.equal(jsonField(out.stdout.join(""), "workspace"), WORKSPACE);
    assert.equal(out.value, 0);
  });

  it("--workspace also wins over the input folder, and --all reports every workspace", async () => {
    const { layer } = makeWorld({ states: { [WORKSPACE]: { jobs: [job({ id: "a", status: "running" })] }, [OTHER]: { jobs: [job({ id: "b", status: "running" })] } } });
    const named = await run(at(statuslineWith(["--json", "--workspace", OTHER], Effect.succeed({ cwd: "/somewhere" }))), layer);
    assert.equal(jsonField(named.stdout.join(""), "workspace"), OTHER);
    const all = await run(at(statuslineWith(["--json", "--all"], Effect.succeed(null))), layer);
    assert.equal(jsonField(all.stdout.join(""), "workspace"), null);
    assert.equal(jsonField(all.stdout.join(""), "running"), 2);
  });

  it("an unknown flag is a usage error", async () => {
    const { layer } = makeWorld();
    const error = await failure(statuslineWith(["--nope"], Effect.succeed(null)), layer);
    assert.equal(error.code, 3);
  });
});

describe("prune command", () => {
  it("--days 0 and --max-jobs 0 are accepted as no limit", async () => {
    const { layer, recorder } = makeWorld();
    const out = await run(prune(["--days", "0", "--max-jobs", "0"]), layer);
    assert.equal(out.value, 0);
    assert.deepEqual(recorder.pruned[0]?.request, { days: 0, maxJobs: 0, dryRun: false });
  });

  it("an unknown flag is a usage error and nothing is pruned", async () => {
    const { layer, recorder } = makeWorld();
    const error = await failure(prune(["--bogus"]), layer);
    assert.equal(error.code, 3);
    assert.deepEqual(recorder.pruned, []);
  });

  it("formats sizes of bytes, KB and MB", async () => {
    for (const [bytes, text] of [[1023, "1023 B"], [1024, "1.0 KB"], [1_048_575, "1024.0 KB"], [1_048_576, "1.0 MB"], [5_592_405, "5.3 MB"]] as const) {
      const { layer } = makeWorld({ prune: (workspace) => ({ workspace, removedJobs: [], removedFiles: 0, freedBytes: bytes, keptJobs: 0, dryRun: false }) });
      const out = await run(prune([]), layer);
      assert.ok(out.stdout[0]?.includes(`(${text})`), out.stdout[0]);
    }
  });
});

describe("answer command edge cases", () => {
  const permissions = ["per_aaa", "per_aab"].map((id) => permissionItem({ id, action: "shell", resources: ["ls"], save: [] }));
  const waiting = job({ id: "task-ask", status: "waiting-input", opencodeSessionId: "ses_1" });
  const worldWith = (inbox: ReadonlyArray<InboxItem>) => makeWorld({ states: { [WORKSPACE]: { jobs: [waiting] } }, inbox });

  it("an ambiguous --item is a usage error and nothing is sent", async () => {
    const { layer, recorder } = worldWith(permissions);
    const error = await failure(answer(["task-ask", "once", "--item", "per_aa"]), layer);
    assert.equal(error.code, 3);
    assert.match(error.message, /More than one waiting item matches --item per_aa/);
    assert.deepEqual(recorder.inboxReplies, []);
    assert.deepEqual(recorder.inboxSaves, []);
  });

  it("--reject on a permission sends a reject with the text as the reason", async () => {
    const { layer, recorder } = worldWith(permissions);
    const out = await run(answer(["task-ask", "too risky", "--reject", "--json"]), layer);
    assert.equal(out.value, 0);
    assert.deepEqual(recorder.inboxReplies.map((entry) => entry.reply), [{ decision: "reject", message: "too risky", summary: "reject (too risky)" }]);
    assert.deepEqual(recorder.inboxSaves.map((save) => [save.items.length, save.answered]), [[1, ["per_aaa"]]]);
  });

  it("a permission answer that is not once, always or reject is a usage error", async () => {
    const { layer, recorder } = worldWith(permissions);
    const error = await failure(answer(["task-ask", "maybe"]), layer);
    assert.equal(error.code, 3);
    assert.deepEqual(recorder.inboxReplies, []);
  });

  it("answers a form with --field pairs", async () => {
    const form = formItem({ id: "frm_1", title: "T", fields: [{ key: "a", type: "text" }, { key: "n", type: "integer" }] });
    const { layer, recorder } = worldWith([form]);
    const out = await run(answer(["task-ask", "--field", "a=hello", "--field", "n=3"]), layer);
    assert.equal(out.value, 0);
    assert.deepEqual(recorder.inboxReplies.map((entry) => entry.reply), [{ answer: { a: "hello", n: 3 }, summary: "a = hello; n = 3" }]);
    assert.match(out.stdout.join("\n"), /OpenCode continues\. Wait for the result with: wait-and-result task-ask/);
  });

  it("a wrong --field value is a usage error before anything is sent", async () => {
    const form = formItem({ id: "frm_1", title: "T", fields: [{ key: "n", type: "integer" }, { key: "a", type: "text" }] });
    const { layer, recorder } = worldWith([form]);
    const error = await failure(answer(["task-ask", "--field", "n=x"]), layer);
    assert.equal(error.code, 3);
    assert.match(error.message, /n needs a whole number/);
    assert.deepEqual(recorder.inboxReplies, []);
  });

  it("an unknown job is not found (exit 4)", async () => {
    const { layer } = worldWith(permissions);
    assert.equal((await failure(answer(["task-missing", "once"]), layer)).code, 4);
  });
});
