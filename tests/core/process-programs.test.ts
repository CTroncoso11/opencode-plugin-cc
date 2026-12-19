import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Effect, Fiber } from "effect";
import { withPrivateIndex } from "../../plugins/opencode/src/core/git.ts";
import { Process, ProcessLive, run, spawnOrphan } from "../../plugins/opencode/src/core/services/Process.ts";
import { isProcessAlive } from "../../plugins/opencode/src/lib/process.ts";
import { runCommand } from "../promise-api/process.ts";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";

const SLEEPER = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)";
const tmp = (t: { after: (fn: () => void) => void }): string => {
  const dir = createTmpDir("opencode-process-programs");
  t.after(() => cleanupTmpDir(dir));
  return dir;
};

const until = async (ready: () => boolean): Promise<void> => {
  for (let waited = 0; !ready(); waited += 20) {
    assert.ok(waited < 10_000, "timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const pidFrom = async (file: string): Promise<number> => {
  await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8") !== "");
  return Number(fs.readFileSync(file, "utf8"));
};

test("an interrupted run kills the child and ends only after it has closed", async (t) => {
  const pidFile = path.join(tmp(t), "pid");
  const fiber = Effect.runFork(run(process.execPath, ["-e", SLEEPER, pidFile]));
  const pid = await pidFrom(pidFile);
  assert.equal(isProcessAlive(pid), true);
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(isProcessAlive(pid), false);
});

test("run through the Process service stops its child when interrupted", async (t) => {
  const pidFile = path.join(tmp(t), "pid");
  const program = Effect.flatMap(Process, (proc) => proc.run(process.execPath, ["-e", SLEEPER, pidFile])).pipe(Effect.provide(ProcessLive));
  const fiber = Effect.runFork(program);
  const pid = await pidFrom(pidFile);
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(isProcessAlive(pid), false);
});

test("the signal option kills the child and the result keeps what it wrote", async (t) => {
  const pidFile = path.join(tmp(t), "pid");
  const controller = new AbortController();
  const script = "process.stdout.write('partial'); require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)";
  const pending = runCommand(process.execPath, ["-e", script, pidFile], { signal: controller.signal });
  const pid = await pidFrom(pidFile);
  controller.abort();
  const result = await pending;
  assert.equal(result.stdout, "partial");
  assert.notEqual(result.exitCode, 0);
  assert.equal(isProcessAlive(pid), false);
});

test("a command that cannot start is exit code 1 with the error on stderr", async () => {
  const result = await Effect.runPromise(run("definitely-not-a-command-xyz", []));
  assert.equal(result.exitCode, 1);
  assert.notEqual(result.stderr, "");
});

test("multi-byte output split across chunks stays whole", async () => {
  const script = "const text = '\\u20ac'.repeat(50000); process.stdout.write(Buffer.from(text));";
  const result = await Effect.runPromise(run(process.execPath, ["-e", script]));
  assert.equal(result.stdout, "\u20ac".repeat(50000));
});

test("spawnOrphan starts a process outside the tree and answers its pid", async (t) => {
  const pidFile = path.join(tmp(t), "pid");
  const pid = await Effect.runPromise(spawnOrphan(process.execPath, ["-e", SLEEPER, pidFile]));
  t.after(() => {
    try {
      process.kill(pid);
    } catch {
      // Already gone
    }
  });
  assert.equal(await pidFrom(pidFile), pid);
  assert.equal(isProcessAlive(pid), true);
});

test("an interrupted spawnOrphan leaves no process running", async (t) => {
  const pidFile = path.join(tmp(t), "pid");
  await Effect.runPromise(Fiber.interrupt(Effect.runFork(spawnOrphan(process.execPath, ["-e", SLEEPER, pidFile]))));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  if (fs.existsSync(pidFile)) assert.equal(isProcessAlive(Number(fs.readFileSync(pidFile, "utf8"))), false);
});

test("the private index is removed when its program is interrupted", async (t) => {
  const repo = tmp(t);
  const git = (...args: string[]) => runCommand("git", args, { cwd: repo });
  await git("init");
  await git("config", "user.email", "test@test.com");
  await git("config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  await git("add", ".");
  await git("commit", "-m", "init");
  let index = "";
  const program = withPrivateIndex(repo, (env) => Effect.sync(() => { index = env.GIT_INDEX_FILE; }).pipe(Effect.andThen(Effect.never)));
  const fiber = Effect.runFork(program.pipe(Effect.provide(ProcessLive)));
  await until(() => index !== "");
  assert.equal(fs.existsSync(index), true);
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(fs.existsSync(index), false);
});
