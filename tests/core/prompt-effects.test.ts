import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { codegraphAdvice, codegraphQueries } from "../../plugins/opencode/src/core/codegraph-advice.ts";
import { codegraphTools } from "../../plugins/opencode/src/core/codegraph-run.ts";
import { CONFIG_DEFAULTS, type Config } from "../../plugins/opencode/src/core/domain/config.ts";
import { NoSummarizer, shapePrompt, Summarizer } from "../../plugins/opencode/src/core/prompt-shape.ts";
import { chainNextQueued } from "../../plugins/opencode/src/core/queue-batch.ts";
import { attachmentDigests, notCacheable, ResultCache, ResultCacheLive } from "../../plugins/opencode/src/core/result-cache.ts";
import { Codegraph, CodegraphOnProcess } from "../../plugins/opencode/src/core/services/Codegraph.ts";
import { FileLockLive } from "../../plugins/opencode/src/core/services/FileLock.ts";
import { Git } from "../../plugins/opencode/src/core/services/Git.ts";
import { Process, type CommandResult } from "../../plugins/opencode/src/core/services/Process.ts";
import { Settings } from "../../plugins/opencode/src/core/services/Settings.ts";
import { relatedPlan } from "../../plugins/opencode/src/core/verify-related.ts";
import { queueFile, readQueue } from "../../plugins/opencode/src/lib/queue.ts";
import { upsertJob } from "../../plugins/opencode/src/lib/state.ts";

let dir: string;
let dataDir: string;
const savedData = process.env["OPENCODE_COMPANION_DATA"];

before(() => {
  dir = createTmpDir("prompt-effects");
  dataDir = createTmpDir("prompt-effects-data");
  process.env["OPENCODE_COMPANION_DATA"] = dataDir;
});

after(() => {
  if (savedData === undefined) delete process.env["OPENCODE_COMPANION_DATA"];
  else process.env["OPENCODE_COMPANION_DATA"] = savedData;
  cleanupTmpDir(dir);
  cleanupTmpDir(dataDir);
});

const settingsLayer = (config: Partial<Config>) =>
  Layer.succeed(Settings, {
    get: () => Effect.succeed({ ...CONFIG_DEFAULTS, ...config }),
    scope: () => Effect.succeed({}),
    set: () => Effect.succeed({}),
    model: () => Effect.succeed({ model: undefined, source: "agent default", profile: null }),
  });

interface ProcessCall {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const processLayer = (answer: (args: ReadonlyArray<string>) => CommandResult, calls: ProcessCall[] = [], cli: string | null = "/bin/codegraph") =>
  Layer.succeed(Process, {
    which: (name) => Effect.succeed(name === "codegraph" && cli ? Option.some(cli) : Option.none()),
    run: (command, args) => Effect.sync(() => {
      calls.push({ command, args });
      return answer(args);
    }),
    isAlive: () => Effect.succeed(false),
    runsScript: () => Effect.succeed(false),
    killTree: () => Effect.void,
    spawnOrphan: () => Effect.die("not in tests"),
    scoped: () => Effect.die("not in tests"),
  });

const ok = (stdout: string): CommandResult => ({ stdout, stderr: "", exitCode: 0 });

const write = (name: string, text: string | Buffer): string => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

describe("shapePrompt", () => {
  const base = { settings: {}, redact: true, display: (file: string) => path.basename(file) };

  it("redacts the prompt and text attachments into copies, and leaves binary files alone", async () => {
    const secret = write("env.txt", "API_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789AB\n");
    const binary = write("logo.bin", Buffer.from([0, 1, 2, 3]));
    const copyDir = path.join(dir, "copies-1");
    const shaped = await Effect.runPromise(shapePrompt({
      ...base, prompt: "use key AKIAABCDEFGHIJKLMNOP", files: [secret, binary], copyDir,
    }).pipe(Effect.provide(NoSummarizer)));
    assert.equal(shaped.prompt, "use key [REDACTED AWS access key]");
    assert.equal(shaped.record.redacted, 2);
    assert.equal(shaped.files[1], binary);
    assert.notEqual(shaped.files[0], secret);
    assert.match(fs.readFileSync(shaped.files[0] ?? "", "utf8"), /\[REDACTED/);
    assert.match(fs.readFileSync(secret, "utf8"), /ghp_/);
  });

  it("keeps secrets with redact off, trims big files and drops attachments over maxFiles", async () => {
    const big = write("big.log", "x".repeat(10_000));
    const extra = write("extra.txt", "extra");
    const shaped = await Effect.runPromise(shapePrompt({
      ...base, redact: false, prompt: "key AKIAABCDEFGHIJKLMNOP", files: [big, extra], copyDir: path.join(dir, "copies-2"),
      settings: { maxFileBytes: 1_000, maxFiles: 1 },
    }).pipe(Effect.provide(NoSummarizer)));
    assert.match(shaped.prompt, /^key AKIAABCDEFGHIJKLMNOP\n\nNot attached, to keep the prompt short: extra\.txt\./);
    assert.deepEqual(shaped.record.droppedFiles, ["extra.txt"]);
    assert.equal(shaped.files.length, 1);
    assert.ok(fs.statSync(shaped.files[0] ?? "").size <= 1_000);
  });

  it("summarizes the longest piece with the cheap model before trimming to the budget", async () => {
    const summarized: string[] = [];
    const summarizer = Layer.succeed(Summarizer, {
      summarize: (text) => Effect.sync(() => {
        summarized.push(text);
        return Option.some("3 tests failed in src/a.ts");
      }),
    });
    const log = Array.from({ length: 300 }, (_, i) => `ERROR test ${i} failed at src/a.ts:${i}`).join("\n");
    const shaped = await Effect.runPromise(shapePrompt({
      ...base, prompt: `Fix the tests.\n\`\`\`\n${log}\n\`\`\``, files: [], copyDir: path.join(dir, "copies-3"), settings: { inputTokenBudget: 500 },
    }).pipe(Effect.provide(summarizer)));
    assert.equal(summarized.length, 1);
    assert.match(shaped.prompt, /\[Summary of a long block\]\n3 tests failed in src\/a\.ts/);
    assert.equal(shaped.record.summarized, 1);
    assert.ok((shaped.record.inputTokens ?? Infinity) <= 500);
  });

  it("trims to the budget when no cheap model summarizes", async () => {
    const shaped = await Effect.runPromise(shapePrompt({
      ...base, prompt: "word ".repeat(20_000), files: [], copyDir: path.join(dir, "copies-4"), settings: { inputTokenBudget: 1_000 },
    }).pipe(Effect.provide(NoSummarizer)));
    assert.ok(shaped.prompt.length <= 4_000);
    assert.ok((shaped.record.trimmedChars ?? 0) > 90_000);
  });
});

describe("Codegraph service", () => {
  it("runs explore, sync and affected through the CLI and decodes affected tests", async () => {
    const calls: ProcessCall[] = [];
    const answer = (args: ReadonlyArray<string>): CommandResult =>
      args[0] === "affected" ? ok(JSON.stringify({ changedFiles: ["a.ts"], affectedTests: ["tests/a.test.ts"] })) : ok(`${args[0]} output`);
    const program = Effect.gen(function* () {
      const codegraph = yield* Codegraph;
      fs.mkdirSync(path.join(dir, "repo", ".codegraph"), { recursive: true });
      const status = yield* codegraph.status(path.join(dir, "repo"));
      return {
        status,
        explore: yield* codegraph.explore("/repo", "runTask"),
        synced: yield* codegraph.sync("/repo"),
        affected: yield* codegraph.affected("/repo", ["a.ts"]),
      };
    });
    const result = await Effect.runPromise(program.pipe(Effect.provide(CodegraphOnProcess), Effect.provide(processLayer(answer, calls))));
    assert.ok(result.status.indexed);
    assert.deepEqual(result.explore, Option.some("explore output"));
    assert.equal(result.synced, true);
    assert.deepEqual(result.affected, Option.some(["tests/a.test.ts"]));
    assert.deepEqual(calls.map((call) => call.args[0]), ["explore", "sync", "affected"]);
    assert.deepEqual(calls[0]?.args, ["explore", "runTask", "--path", "/repo", "--max-files", "4"]);
  });

  it("answers None without the CLI or when a command fails", async () => {
    const without = await Effect.runPromise(Effect.flatMap(Codegraph, (codegraph) => codegraph.explore("/repo", "x")).pipe(
      Effect.provide(CodegraphOnProcess), Effect.provide(processLayer(() => ok("never"), [], null)),
    ));
    assert.ok(Option.isNone(without));
    const failed = await Effect.runPromise(Effect.flatMap(Codegraph, (codegraph) => codegraph.affected("/repo", ["a"])).pipe(
      Effect.provide(CodegraphOnProcess), Effect.provide(processLayer(() => ({ stdout: "", stderr: "boom", exitCode: 2 }))),
    ));
    assert.ok(Option.isNone(failed));
  });

  it("never passes a query that starts with a dash to the CLI", async () => {
    const calls: ProcessCall[] = [];
    const program = Effect.gen(function* () {
      const codegraph = yield* Codegraph;
      return [yield* codegraph.explore("/repo", "--help"), yield* codegraph.lookup("/repo", "node", "-x")];
    });
    const result = await Effect.runPromise(program.pipe(Effect.provide(CodegraphOnProcess), Effect.provide(processLayer(() => ok("out"), calls))));
    assert.ok(result.every(Option.isNone));
    assert.equal(calls.length, 0);
  });

  it("serves explore and lookups as client MCP tools", async () => {
    const calls: ProcessCall[] = [];
    const tools = await Effect.runPromise(codegraphTools("/repo").pipe(
      Effect.provide(CodegraphOnProcess), Effect.provide(processLayer((args) => (args[0] === "impact" ? { stdout: "", stderr: "", exitCode: 1 } : ok(`${args[0]}:${args[1]}`)), calls)),
    ));
    assert.deepEqual(tools.map((tool) => tool.name), ["explore", "node", "callers", "callees", "impact"]);
    const explore = await tools[0]?.handler({ query: "runTask" }, {});
    assert.deepEqual(explore, { content: [{ type: "text", text: "explore:runTask" }] });
    const impact = await tools[4]?.handler({ name: "runTask" }, {});
    assert.equal(impact?.isError, true);
  });
});

describe("codegraph advice", () => {
  const advise = (config: Partial<Config>, cli: string | null, workspace: string) =>
    Effect.runPromise(codegraphAdvice(workspace).pipe(Effect.provide(Layer.mergeAll(settingsLayer(config), processLayer(() => ok(""), [], cli)))));

  it("passes when codegraph is not installed and off, warns when it is on but unusable", async () => {
    assert.deepEqual(await advise({}, null, dir), { status: "PASS", detail: "not installed (optional)" });
    assert.equal((await advise({ codegraph: { enabled: true } }, null, dir)).status, "WARN");
    const unindexed = await advise({ codegraph: { enabled: true } }, "/bin/codegraph", path.join(dir, "plain"));
    assert.equal(unindexed.status, "WARN");
    assert.match(unindexed.hint ?? "", /codegraph init/);
    const off = await advise({}, "/bin/codegraph", path.join(dir, "repo"));
    assert.equal(off.status, "PASS");
    assert.equal(off.suggest, true);
  });

  it("counts the codegraph queries of the jobs that finished in a range", async () => {
    const workspace = path.join(dir, "count-ws");
    fs.mkdirSync(workspace, { recursive: true });
    const pack = (queries: number) => ({ codegraph: { mode: "client", mapped: false, queries, synced: false } });
    upsertJob(workspace, { id: "a", completedAt: "2026-12-18T10:00:00.000Z", promptPack: pack(3) });
    upsertJob(workspace, { id: "b", completedAt: "2026-12-10T10:00:00.000Z", promptPack: pack(5) });
    upsertJob(workspace, { id: "c", completedAt: "2026-12-18T11:00:00.000Z" });
    const count = await Effect.runPromise(codegraphQueries(workspace, false, Date.parse("2026-12-17T00:00:00Z"), Date.parse("2026-12-19T00:00:00Z")));
    assert.equal(count, 3);
  });
});

describe("relatedPlan", () => {
  const gitLayer = (files: ReadonlyArray<string> | null) =>
    Layer.succeed(Git, {
      root: () => Effect.succeed(Option.none()),
      snapshot: () => Effect.succeed(Option.none()),
      diff: () => Effect.succeed(Option.none()),
      changes: () => Effect.succeed(files ? Option.some({ files, stat: "", lines: 1 }) : Option.none()),
    });
  const codegraphLayer = (tests: ReadonlyArray<string> | null, indexed = true) =>
    Layer.succeed(Codegraph, {
      status: () => Effect.succeed({ cli: Option.some("/bin/codegraph"), indexed }),
      explore: () => Effect.succeed(Option.none()),
      lookup: () => Effect.succeed(Option.none()),
      sync: () => Effect.succeed(true),
      affected: () => Effect.succeed(Option.fromNullishOr(tests)),
    });
  const plan = (command: string, files: ReadonlyArray<string> | null, tests: ReadonlyArray<string> | null, indexed = true) =>
    Effect.runPromise(relatedPlan({ directory: dir, since: "tree", command, cwd: path.join(dir, "pkg") }).pipe(
      Effect.provide(Layer.mergeAll(gitLayer(files), codegraphLayer(tests, indexed))),
    ));

  before(() => {
    write("pkg/package.json", JSON.stringify({ scripts: { test: "node --test tests/", unit: "jest" } }));
  });

  it("runs the codegraph-affected tests first", async () => {
    const result = await plan("npm test", ["src/a.ts"], ["tests/a.test.ts"]);
    assert.deepEqual(result, { command: "node --test tests/a.test.ts", reason: "codegraph", detail: "1 test file(s) from codegraph affected" });
  });

  it("falls back to the runner's related option, then to the full command", async () => {
    assert.equal((await plan("npm run unit", ["src/a.ts"], [], false)).command, "npm run unit -- --findRelatedTests src/a.ts");
    assert.deepEqual(await plan("npm test", ["src/a.ts"], [], true), { command: "npm test", reason: "full", detail: "no related-test source for this command" });
    assert.equal((await plan("npm test", [], ["x"])).reason, "full");
    assert.equal((await plan("npm test", null, ["x"])).detail, "no changed files found");
  });
});

describe("result cache", () => {
  it("digests attachments by content, so changed files miss the cache", () => {
    const file = path.join(dir, "log.txt");
    fs.writeFileSync(file, "first");
    const before = attachmentDigests({ file: [file] });
    assert.deepEqual(attachmentDigests({ file: [file] }), before);
    fs.writeFileSync(file, "second");
    assert.notDeepEqual(attachmentDigests({ file: [file] }), before);
    assert.deepEqual(attachmentDigests({}), []);
  });

  it("saves and finds a result within the TTL only", async () => {
    const workspace = path.join(dir, "cache-ws");
    fs.mkdirSync(workspace, { recursive: true });
    const program = Effect.gen(function* () {
      const cache = yield* ResultCache;
      yield* TestClock.setTime(1_000);
      yield* cache.save(workspace, "k", { jobId: "job-1", at: 1_000, rendered: "answer", summary: "answer" }, 5_000);
      const fresh = yield* cache.lookup(workspace, "k", 5_000);
      yield* TestClock.setTime(7_000);
      const stale = yield* cache.lookup(workspace, "k", 5_000);
      const other = yield* cache.lookup(workspace, "missing", 5_000);
      return { fresh, stale, other };
    });
    const result = await Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(ResultCacheLive, TestClock.layer()))));
    assert.equal(Option.getOrNull(result.fresh)?.rendered, "answer");
    assert.ok(Option.isNone(result.stale));
    assert.ok(Option.isNone(result.other));
  });

  it("only caches read-only tasks that start a session, unless --no-reuse", () => {
    assert.equal(notCacheable({ isWrite: false }, 1_000), null);
    assert.match(notCacheable({ isWrite: false }, 0) ?? "", /resultTtlMs/);
    assert.match(notCacheable({ isWrite: true }, 1_000) ?? "", /edit/);
    assert.match(notCacheable({ isWrite: false, resumeSessionId: "ses" }, 1_000) ?? "", /session/);
    assert.match(notCacheable({ isWrite: false, flags: { "no-reuse": true } }, 1_000) ?? "", /no-reuse/);
  });
});

describe("chainNextQueued", () => {
  const workspace = () => path.join(dir, "queue-ws");
  const item = (id: string, taskText: string, status = "queued") =>
    ({ id, title: id, request: { taskText, flags: {} }, status, jobId: null, addedAt: "2026-12-18T10:00:00Z", startedAt: null, finishedAt: null });
  const writeQueue = (items: ReturnType<typeof item>[]) => {
    fs.mkdirSync(path.dirname(queueFile(workspace())), { recursive: true });
    fs.writeFileSync(queueFile(workspace()), JSON.stringify({ runner: null, items }));
  };
  const chain = (index: number, config: Partial<Config> = { batch: { enabled: true, maxTasks: 3 } }, shareable = true) =>
    Effect.runPromise(chainNextQueued({ workspace: workspace(), sessionId: "ses_1", index, shareable }).pipe(
      Effect.provide(Layer.mergeAll(FileLockLive, settingsLayer(config))),
    ));

  it("hands the session to the next small queued task, up to batch.maxTasks", async () => {
    fs.mkdirSync(workspace(), { recursive: true });
    writeQueue([item("q1", "done", "completed"), item("q2", "fix typo"), item("q3", "fix other typo")]);
    assert.deepEqual(await chain(0), Option.some({ sessionId: "ses_1", index: 1 }));
    const next = readQueue(workspace()).items[1];
    assert.equal(next?.request["resumeSessionId"], "ses_1");
    assert.deepEqual(next?.request["batch"], { sessionId: "ses_1", index: 1 });
    writeQueue([item("q3", "fix other typo")]);
    assert.ok(Option.isNone(await chain(2)));
  });

  it("does nothing when batching is off, the task cannot share, or the next task is big", async () => {
    writeQueue([item("q4", "x".repeat(5_000))]);
    assert.ok(Option.isNone(await chain(0)));
    writeQueue([item("q5", "small")]);
    assert.ok(Option.isNone(await chain(0, {})));
    assert.ok(Option.isNone(await chain(0, undefined, false)));
    assert.equal(readQueue(workspace()).items[0]?.request["resumeSessionId"], undefined);
  });
});
