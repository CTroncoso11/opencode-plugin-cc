import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect, Exit, Fiber, Option, Scope } from "effect";
import { CommandFailedError } from "../../../plugins/opencode/src/core/errors.ts";
import { Process, ProcessLive } from "../../../plugins/opencode/src/core/services/Process.ts";
import { isProcessAlive, killProcessTree } from "../../../plugins/opencode/src/lib/process.ts";
import { eventually, FIXTURES, NO_COVERAGE, NODE, trickyDir } from "./helpers.ts";

const IDLE = path.join(FIXTURES, "idle.ts");
const nodeArgs = (...args: string[]): string[] => ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", ...args];

const useProcess = <A, E>(f: (process: Process["Service"]) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(Process, f)).pipe(Effect.provide(ProcessLive)));

const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown =>
  Exit.isFailure(exit) ? exit.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error] : []))[0] : undefined;

describe("the live Process service", () => {
  it("finds executables on PATH and reports a missing one as none", async () => {
    const found = await useProcess((p) => p.which("node"));
    assert.equal(Option.isSome(found), true);
    assert.equal(Option.isNone(await useProcess((p) => p.which("definitely-not-a-command-xyz"))), true);
  });

  it("runs a command and returns its exit code, output and a spawn failure as code 1", async () => {
    const ok = await useProcess((p) => p.run(process.execPath, ["-e", "console.log('日本'); process.exit(3)"]));
    assert.equal(ok.exitCode, 3);
    assert.equal(ok.stdout.trim(), "日本");
    const missing = await useProcess((p) => p.run("definitely-not-a-command-xyz", []));
    assert.equal(missing.exitCode, 1);
  });

  it("answers whether a pid is alive and whether it runs a script", async () => {
    assert.equal(await useProcess((p) => p.isAlive(process.pid)), true);
    assert.equal(await useProcess((p) => p.isAlive(2 ** 22 + 31_337)), false);
    assert.equal(await useProcess((p) => p.runsScript(2 ** 22 + 31_337, "x")), false);
    assert.equal(await useProcess((p) => p.runsScript(process.pid, "definitely-not-in-the-command-line-xyz")), false);
    assert.equal(await useProcess((p) => p.killTree(2 ** 22 + 31_337)), undefined);
  });

  it("starts an orphan and maps a failure to CommandFailedError", async (t) => {
    const dir = trickyDir(t, "core-proc");
    const pid = await useProcess((p) => p.spawnOrphan(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { env: NO_COVERAGE }));
    assert.equal(isProcessAlive(pid), true);
    await useProcess((p) => p.killTree(pid));
    await eventually(() => !isProcessAlive(pid));
    const exit = await Effect.runPromiseExit(Effect.flatMap(Process, (p) => p.spawnOrphan(process.execPath, ["-e", "0"], { logFile: path.join(dir, "missing", "x.log") })).pipe(Effect.provide(ProcessLive)));
    assert.ok(failureOf(exit) instanceof CommandFailedError);
  });
});

describe("scoped child processes", { skip: !NODE && "node is not installed" }, () => {
  it("reports the exit code of a child that ends, and leaves it alone when the scope closes", async () => {
    const code = await useProcess((p) => Effect.flatMap(p.scoped(process.execPath, ["-e", "process.exit(5)"]), (child) => child.exited));
    assert.equal(code, 5);
  });

  it("kills a child that is still running when the scope closes", async () => {
    let pid = 0;
    await useProcess((p) => Effect.gen(function* () {
      const child = yield* p.scoped(process.execPath, nodeArgs(IDLE), { cwd: FIXTURES, env: NO_COVERAGE });
      pid = child.pid;
      assert.equal(isProcessAlive(pid), true);
    }));
    await eventually(() => !isProcessAlive(pid));
  });

  it("kills the child when the fiber that holds it is interrupted", async () => {
    let pid = 0;
    await Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.scoped(Effect.flatMap(Process, (p) => Effect.gen(function* () {
        const child = yield* p.scoped(process.execPath, nodeArgs(IDLE), { env: NO_COVERAGE });
        pid = child.pid;
        yield* Effect.never;
      }))).pipe(Effect.provide(ProcessLive)));
      yield* Effect.promise(() => eventually(() => pid > 0));
      yield* Fiber.interrupt(fiber);
    }));
    await eventually(() => !isProcessAlive(pid));
  });

  it("kills a run's child when the fiber that waits for it is interrupted", async (t) => {
    const pidFile = path.join(trickyDir(t, "core-run"), "pid");
    const script = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => undefined, 1000);`;
    const fiber = Effect.runFork(Effect.flatMap(Process, (p) => p.run(process.execPath, ["-e", script], { env: NO_COVERAGE })).pipe(Effect.provide(ProcessLive)));
    await eventually(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await Effect.runPromise(Fiber.interrupt(fiber));
    await eventually(() => !isProcessAlive(pid));
  });

  it("does not kill a pid again after the child exited on its own", async (t) => {
    const killed: number[] = [];
    t.mock.method(process, "kill", (target: number) => {
      killed.push(target);
      return true;
    });
    await useProcess((p) => Effect.gen(function* () {
      const child = yield* p.scoped(process.execPath, ["-e", "0"]);
      yield* child.exited;
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
    }));
    t.mock.restoreAll();
    assert.deepEqual(killed, []);
  });

  it("fails with CommandFailedError when the command or the folder does not exist", async (t) => {
    const dir = trickyDir(t, "core-proc");
    for (const [command, cwd] of [["definitely-not-a-command-xyz", undefined], [process.execPath, path.join(dir, "missing")]] as const) {
      const exit = await Effect.runPromiseExit(Effect.scoped(Effect.flatMap(Process, (p) => p.scoped(command, ["-e", "0"], { cwd }))).pipe(Effect.provide(ProcessLive)));
      const error = failureOf(exit);
      assert.ok(error instanceof CommandFailedError);
      assert.match(error.message, /did not start/);
    }
  });

  it("cleans up a child that is already gone without error", async () => {
    const pid = await useProcess((p) => Effect.gen(function* () {
      const child = yield* p.scoped(process.execPath, nodeArgs(IDLE), { env: NO_COVERAGE });
      killProcessTree(child.pid, "SIGKILL");
      yield* child.exited;
      return child.pid;
    }));
    assert.equal(isProcessAlive(pid), false);
  });
});
