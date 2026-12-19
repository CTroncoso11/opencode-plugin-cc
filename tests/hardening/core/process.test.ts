import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { Effect, Exit, Fiber, Option } from "effect";
import { buildSpawnCommand, escapeCmdArgument, isProcessAlive, isScriptProcess, killProcessTree, mergeEnv, opencodeServiceCommand, processCommandLine, resolveExecutable, spawnDetached } from "../../../plugins/opencode/src/lib/process.ts";
import { runCommand, spawnOrphan } from "../../promise-api/process.ts";
import { ProcessLive, Process } from "../../../plugins/opencode/src/core/services/Process.ts";
import { CommandFailedError } from "../../../plugins/opencode/src/core/errors.ts";
import { tempDir, withEnv } from "./harness.ts";
import { childExit } from "../../helpers.mjs";
import { waitFor } from "../../support.ts";

const NODE = process.execPath;
const SLEEP_MS = 30_000;
const sleeper = ["-e", `setTimeout(() => {}, ${SLEEP_MS})`];

const exists = (...files: string[]) => (file: string): boolean => files.includes(file);

test("executables resolve on PATH like a shell would, per platform", () => {
  const posix = { platform: "linux", env: { PATH: "/a:/b" } };
  assert.equal(resolveExecutable("tool", { ...posix, exists: exists("/b/tool") }), "/b/tool");
  assert.equal(resolveExecutable("tool", { ...posix, exists: exists() }), null);
  assert.equal(resolveExecutable("/abs/tool", { ...posix, exists: exists("/abs/tool") }), "/abs/tool");
  assert.equal(resolveExecutable("tool", { platform: "linux", env: {}, exists: exists("/a/tool") }), null);
  const windows = { platform: "win32", env: { Path: "C:\\a;C:\\b" } };
  assert.equal(resolveExecutable("tool", { ...windows, exists: exists("C:\\a\\tool.cmd", "C:\\b\\tool.exe") }), "C:\\b\\tool.exe", "native beats a shim earlier on PATH");
  assert.equal(resolveExecutable("tool", { ...windows, exists: exists("C:\\a\\tool.bat") }), "C:\\a\\tool.bat");
  assert.equal(resolveExecutable("tool.ps1", { ...windows, exists: exists("C:\\a\\tool.ps1") }), "C:\\a\\tool.ps1");
  assert.equal(resolveExecutable("C:\\x\\tool", { ...windows, exists: exists("C:\\x\\tool.com") }), "C:\\x\\tool.com");
  assert.equal(resolveExecutable("C:\\x\\missing", { ...windows, exists: exists() }), null);
});

test("a real file path resolves on a posix platform only when it can be executed", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "tool.sh").replaceAll("\\", "/");
  fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(resolveExecutable(file, { platform: "linux" }), file);
  assert.equal(resolveExecutable(`${dir.replaceAll("\\", "/")}/missing.sh`, { platform: "linux" }), null);
  assert.equal(resolveExecutable(dir.replaceAll("\\", "/"), { platform: "linux" }), null, "a folder is not an executable");
});

test("cmd.exe arguments are escaped twice and multi-line arguments are refused", () => {
  assert.equal(escapeCmdArgument("plain"), "^^^\"plain^^^\"");
  const hostile = escapeCmdArgument('say "hi" & go');
  assert.ok(!/(^|[^^])[&|<>]/.test(hostile), hostile);
  assert.equal(escapeCmdArgument("back\\"), "^^^\"back\\\\^^^\"");
  assert.throws(() => escapeCmdArgument("a\nb"), /multi-line/);
});

test("spawn commands never use an implicit shell", () => {
  assert.deepEqual(buildSpawnCommand("git", ["status"], { platform: "linux" }), { command: "git", args: ["status"] });
  const exe = buildSpawnCommand("tool", ["a"], { platform: "win32", env: { PATH: "C:\\a" }, exists: exists("C:\\a\\tool.exe") });
  assert.deepEqual(exe, { command: "C:\\a\\tool.exe", args: ["a"] });
  const cmd = buildSpawnCommand("tool", ["a b"], { platform: "win32", env: { PATH: "C:\\a", ComSpec: "C:\\win\\cmd.exe" }, exists: exists("C:\\a\\tool.cmd") });
  assert.equal(cmd.command, "C:\\win\\cmd.exe");
  assert.equal(cmd.windowsVerbatimArguments, true);
  assert.deepEqual(cmd.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(buildSpawnCommand("tool", [], { platform: "win32", env: { PATH: "C:\\a" }, exists: exists("C:\\a\\tool.bat") }).command, "cmd.exe");
  const ps1 = buildSpawnCommand("tool", ["x"], { platform: "win32", env: { PATH: "C:\\a" }, exists: exists("C:\\a\\tool.ps1") });
  assert.equal(ps1.command, "powershell.exe");
  assert.deepEqual(ps1.args, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\a\\tool.ps1", "x"]);
  assert.deepEqual(buildSpawnCommand("unknown", [], { platform: "win32", env: { PATH: "" }, exists: exists() }), { command: "unknown", args: [] });
});

test("mergeEnv overlays variables on the current environment", (t) => {
  withEnv(t, { HARD_CORE_BASE: "base" });
  const env = mergeEnv({ HARD_CORE_EXTRA: "extra", HARD_CORE_BASE: "over" });
  assert.equal(env["HARD_CORE_EXTRA"], "extra");
  assert.equal(env["HARD_CORE_BASE"], "over");
  assert.equal(mergeEnv()["HARD_CORE_BASE"], "base");
  if (process.platform === "win32") {
    withEnv(t, { Hard_Core_Case: "x" });
    const merged = mergeEnv({ HARD_CORE_CASE: "y" });
    assert.equal(Object.keys(merged).filter((key) => key.toUpperCase() === "HARD_CORE_CASE").length, 1);
  }
});

test("runCommand returns output, input echo, cwd, env and exit codes", async (t) => {
  const dir = tempDir(t);
  const ok = await runCommand(NODE, ["-e", "process.stdout.write('out'); process.stderr.write('err')"]);
  assert.deepEqual(ok, { stdout: "out", stderr: "err", exitCode: 0 });
  assert.equal((await runCommand(NODE, ["-e", "process.exit(7)"])).exitCode, 7);
  const echoed = await runCommand(NODE, ["-e", "process.stdin.pipe(process.stdout)"], { input: "piped" });
  assert.equal(echoed.stdout, "piped");
  const cwd = await runCommand(NODE, ["-e", "process.stdout.write(process.cwd())"], { cwd: dir });
  assert.equal(fs.realpathSync(cwd.stdout), fs.realpathSync(dir));
  const env = await runCommand(NODE, ["-e", "process.stdout.write(process.env.HARD_CORE_VAR ?? '')"], { env: { HARD_CORE_VAR: "set" } });
  assert.equal(env.stdout, "set");
  const missing = await runCommand(path.join(dir, "no-such-command.exe"), []);
  assert.equal(missing.exitCode, 1);
  assert.notEqual(missing.stderr, "");
  const badCwd = await runCommand(NODE, ["-e", ""], { cwd: path.join(dir, "missing") });
  assert.equal(badCwd.exitCode, 1);
});

test("runCommand reports a signal-killed child as a failure", async (t) => {
  if (process.platform === "win32") return t.skip("signals do not map to exit codes on Windows");
  const result = await runCommand(NODE, ["-e", "process.kill(process.pid, 'SIGKILL')"]);
  assert.equal(result.exitCode, 1);
});

test("runCommand reports a spawn that throws synchronously as a failed command", async () => {
  const result = await runCommand(NODE, ["bad\0argument"]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /null bytes|ERR_INVALID_ARG_VALUE/);
});

test("spawnDetached writes the child's output to a log file and the child outlives the call", async (t) => {
  const dir = tempDir(t);
  const log = path.join(dir, "out.log");
  const child = spawnDetached(NODE, ["-e", "console.log('from child')"], { logFile: log, cwd: dir });
  assert.ok(child.pid);
  await waitFor("the child to write its log", () => fs.existsSync(log) && fs.readFileSync(log, "utf8").includes("from child"));
  const survivor = spawnDetached(NODE, sleeper);
  const survivorPid = survivor.pid;
  assert.ok(survivorPid);
  t.after(() => killProcessTree(survivorPid));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(isProcessAlive(survivorPid), true, "the detached child keeps running after spawnDetached returns");
  const plain = spawnDetached(NODE, ["-e", ""]);
  assert.ok(plain.pid);
});

test("spawnOrphan returns a live pid, and a bad command rejects", async () => {
  const pid = await spawnOrphan(NODE, sleeper);
  try {
    assert.equal(isProcessAlive(pid), true);
  } finally {
    killProcessTree(pid);
  }
  await waitFor("the process to exit", () => !isProcessAlive(pid));
  await assert.rejects(spawnOrphan(path.resolve("no-such-command-here.exe"), []), /spawn .*no-such-command-here\.exe ENOENT|ENOENT: .*(?:uv|posix)_spawn '.*no-such-command-here\.exe'/);
});

test("process liveness and command lines are read for real processes", async () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(null), false);
  assert.equal(isProcessAlive(undefined), false);
  assert.equal(isProcessAlive(0), false);
  assert.equal(processCommandLine(0), null);
  assert.equal(processCommandLine(-5), null);
  assert.equal(processCommandLine(1.5), null);
  assert.equal(isScriptProcess(null, "x"), false);
  assert.equal(isScriptProcess(2 ** 22 - 1, "x"), false);
  const pid = await spawnOrphan(NODE, ["-e", `/* hard-core-marker */ setTimeout(() => {}, ${SLEEP_MS})`]);
  try {
    await waitFor("the command line of the new process", () => processCommandLine(pid) !== null);
    const line = processCommandLine(pid);
    assert.ok(line?.includes("hard-core-marker"), String(line));
    assert.equal(isScriptProcess(pid, "hard-core-marker"), true);
    assert.equal(isScriptProcess(pid, "another-script.mjs"), false);
  } finally {
    killProcessTree(pid);
  }
});

test("the command line of a process is read from /proc on Linux, and null when it is not there", (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(platform);
  Object.defineProperty(process, "platform", { value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  assert.equal(processCommandLine(2 ** 22 - 1), null);
});

test("killProcessTree stops a process and ignores a missing one", async () => {
  killProcessTree(null);
  killProcessTree(0);
  killProcessTree(2 ** 22 - 1);
  const pid = await spawnOrphan(NODE, sleeper);
  killProcessTree(pid);
  await waitFor("the process to exit", () => !isProcessAlive(pid));
});

test("killProcessTree swallows a missing process group and an already dead process", async (t) => {
  if (process.platform === "win32") return t.skip("process groups are a posix concept");
  const child = spawnDetached(NODE, ["-e", ""]);
  const pid = child.pid;
  assert.ok(pid);
  await childExit(child);
  assert.doesNotThrow(() => killProcessTree(pid));
  assert.doesNotThrow(() => killProcessTree(pid, "SIGKILL"));
  const plain = spawn(NODE, sleeper, { stdio: "ignore" });
  const plainPid = plain.pid;
  assert.ok(plainPid);
  const exited = new Promise((resolve) => plain.once("exit", resolve));
  killProcessTree(plainPid);
  await exited;
  assert.equal(isProcessAlive(plainPid), false, "a process that leads no group still gets the signal");
});

test("the service command needs a native binary", (t) => {
  withEnv(t, { PATH: "" });
  assert.equal(opencodeServiceCommand(), undefined);
});

const runProcess = <A, E>(f: (service: Context) => Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.gen(function* () {
    return yield* f(yield* Process);
  }).pipe(Effect.provide(ProcessLive)));
type Context = Process["Service"];

test("the Process service runs commands and looks up executables", async () => {
  const result = await runProcess((p) => p.run(NODE, ["-e", "process.stdout.write('x')"]));
  assert.equal(result.stdout, "x");
  const found = await runProcess((p) => p.which(NODE));
  assert.ok(Option.isSome(found));
  assert.ok(Option.isNone(await runProcess((p) => p.which("definitely-not-a-command-hard-core"))));
  assert.equal(await runProcess((p) => p.isAlive(process.pid)), true);
  assert.equal(await runProcess((p) => p.runsScript(process.pid, "no-such-script-name")), false);
});

test("the Process service starts and kills orphans, and reports a launch failure", async () => {
  const pid = await runProcess((p) => p.spawnOrphan(NODE, sleeper));
  assert.equal(await runProcess((p) => p.isAlive(pid)), true);
  await runProcess((p) => p.killTree(pid));
  await waitFor("the process to exit", () => !isProcessAlive(pid));
  const failure = await Effect.runPromise(Effect.exit(Effect.gen(function* () {
    return yield* (yield* Process).spawnOrphan(path.resolve("none-here.exe"), []);
  })).pipe(Effect.provide(ProcessLive)));
  assert.ok(Exit.isFailure(failure));
  const error = Exit.findErrorOption(failure);
  assert.ok(Option.isSome(error) && error.value instanceof CommandFailedError);
});

test("a scoped child is killed when its scope closes first", async () => {
  const pid = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const child = yield* (yield* Process).scoped(NODE, sleeper);
    assert.equal(isProcessAlive(child.pid), true);
    return child.pid;
  })).pipe(Effect.provide(ProcessLive)));
  await waitFor("the process to exit", () => !isProcessAlive(pid));
});

test("a scoped child that already exited reports its code and is not killed again", async () => {
  const code = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const child = yield* (yield* Process).scoped(NODE, ["-e", "process.exit(3)"]);
    return yield* child.exited;
  })).pipe(Effect.provide(ProcessLive)));
  assert.equal(code, 3);
});

test("interrupting a fiber that owns a scoped child kills the child", async () => {
  let childPid = 0;
  await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.scoped(Effect.gen(function* () {
      const child = yield* (yield* Process).scoped(NODE, sleeper);
      childPid = child.pid;
      yield* child.exited;
    })));
    yield* Effect.promise(() => waitFor("the child pid", () => childPid > 0));
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.provide(ProcessLive)));
  await waitFor("the process to exit", () => !isProcessAlive(childPid));
});

test("a scoped child that cannot start fails with CommandFailedError", async () => {
  const exit = await Effect.runPromise(Effect.exit(Effect.scoped(Effect.gen(function* () {
    return yield* (yield* Process).scoped(path.resolve("missing-command-hard-core.exe"), []);
  }))).pipe(Effect.provide(ProcessLive)));
  assert.ok(Exit.isFailure(exit));
});
