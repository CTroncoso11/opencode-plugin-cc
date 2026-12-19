import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { isProcessAlive } from "../../plugins/opencode/src/lib/process.ts";
import { runVerifyCommand } from "../../plugins/opencode/src/core/verify.ts";

const node = (code: string): string => `"${process.execPath.replaceAll("\\", "/")}" -e "${code}"`;

async function until(what: string, condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 400 && !condition(); tries++) await sleep(25);
  assert.ok(condition(), `timed out waiting for ${what}`);
}

test("the time limit runs on the clock: a command past it is killed and the run says so", async () => {
  const run = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runVerifyCommand(node("setTimeout(()=>{},60000)"), { cwd: process.cwd(), timeoutMs: 120_000 }));
    yield* Effect.promise(() => sleep(300));
    yield* TestClock.adjust("119 seconds");
    yield* Effect.yieldNow;
    assert.equal(fiber.pollUnsafe(), undefined, "still within the limit");
    yield* TestClock.adjust("2 seconds");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer())));

  assert.equal(run.passed, false);
  assert.equal(run.timedOut, true);
  assert.match(run.output, /Timed out after 120s\./);
});

test("interrupting the run kills the command and waits until it is gone", async (t) => {
  const dir = createTmpDir("verify-interrupt");
  t.after(() => cleanupTmpDir(dir));
  const pidFile = path.join(dir, "pid").replaceAll("\\", "/");

  const pid = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runVerifyCommand(node(`require('fs').writeFileSync('${pidFile}',String(process.pid));setTimeout(()=>{},60000)`), { cwd: process.cwd() }));
    yield* Effect.promise(() => until("the command to start", () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== ""));
    const started = Number(fs.readFileSync(pidFile, "utf8"));
    yield* Fiber.interrupt(fiber);
    return started;
  }));

  // On Linux a killed process stays listed until init reaps it.
  await until("the command to be gone", () => !isProcessAlive(pid));
});
