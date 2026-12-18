import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Effect, Layer, Option } from "effect";
import { TestConsole } from "effect/testing";
import { createTmpDir } from "./helpers.mjs";
import { storedJobs, useDataDir } from "./support.ts";
import { selftest } from "../plugins/opencode/src/core/commands/selftest.ts";
import { Process, type CommandResult } from "../plugins/opencode/src/core/services/Process.ts";
import { StateStoreWithLock } from "../plugins/opencode/src/core/services/StateStore.ts";
import { Workspace } from "../plugins/opencode/src/core/services/Workspace.ts";
import { jobLogPath } from "../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../plugins/opencode/src/lib/tracked-jobs.ts";

const SETUP = JSON.stringify({ installed: true, serverRunning: true, serverVersion: "2.6.3", providers: ["p"], providersError: null });
const MCP = [
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "opencode" } } }),
  JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "task" }] } }),
].join("\n");

const ok = (stdout: string): Effect.Effect<CommandResult> => Effect.succeed({ stdout, stderr: "", exitCode: 0 });

const processWith = (workspace: string, status: string, calls: string[][], created: string[]) =>
  Layer.succeed(Process, {
    which: () => Effect.succeed(Option.none()),
    run: (_command, args) => {
      calls.push([...args]);
      if (args.includes("setup")) return ok(SETUP);
      if (args.some((arg) => arg.includes("mcp-server"))) return ok(MCP);
      if (args.includes("task")) {
        const job = createJobRecord(workspace, "task", { name: "selftest", status });
        created.push(job.id);
        fs.mkdirSync(path.dirname(jobLogPath(workspace, job.id)), { recursive: true });
        fs.writeFileSync(jobLogPath(workspace, job.id), "scratch\n");
      }
      return ok("");
    },
    isAlive: () => Effect.succeed(false),
    runsScript: () => Effect.succeed(false),
    killTree: () => Effect.void,
    spawnOrphan: () => Effect.die("spawnOrphan"),
    scoped: () => Effect.die("scoped"),
  });

const runSelftest = async (workspace: string, status: string) => {
  const calls: string[][] = [];
  const created: string[] = [];
  const layer = Layer.mergeAll(
    processWith(workspace, status, calls, created),
    StateStoreWithLock,
    Layer.succeed(Workspace, { resolve: (cwd) => Effect.succeed(cwd ?? workspace) }),
    TestConsole.layer,
  );
  const code = await Effect.runPromise(selftest(["--cwd", workspace]).pipe(Effect.provide(layer)));
  return { code, calls, created };
};

test("selftest removes its own job record and the job's files, and keeps an older job of the same name", async (t) => {
  useDataDir(t, createTmpDir("selftest-data"));
  const workspace = createTmpDir("selftest-ws");
  const older = createJobRecord(workspace, "task", { name: "selftest", status: "completed" });
  fs.mkdirSync(path.dirname(jobLogPath(workspace, older.id)), { recursive: true });
  fs.writeFileSync(jobLogPath(workspace, older.id), "keep\n");
  const { code, created } = await runSelftest(workspace, "completed");
  const [id] = created;
  assert.equal(code, 0);
  assert.ok(id);
  assert.deepEqual(storedJobs(workspace).map((job) => job.id), [older.id]);
  assert.equal(fs.readFileSync(jobLogPath(workspace, older.id), "utf8"), "keep\n");
  assert.equal(fs.existsSync(jobLogPath(workspace, id)), false);
});

test("selftest cancels a task job that still runs before it removes it", async (t) => {
  useDataDir(t, createTmpDir("selftest-data"));
  const workspace = createTmpDir("selftest-ws");
  const { calls, created } = await runSelftest(workspace, "running");
  const [id] = created;
  assert.ok(id);
  assert.deepEqual(storedJobs(workspace), []);
  assert.equal(fs.existsSync(jobLogPath(workspace, id)), false);
  assert.ok(calls.some((args) => args.includes("cancel") && args.includes(id)));
});
