import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { Effect } from "effect";
import { cleanupTmpDir, createTmpDir } from "../../helpers.mjs";
import { waitFor } from "./helpers.ts";
import { usageError } from "../../support.ts";
import type { VerifyRun } from "../../../plugins/opencode/src/core/domain/verify.ts";
import { verifyLoop, type VerifySteps } from "../../../plugins/opencode/src/core/verify.ts";
import { describeVerifyFailure, MAX_VERIFY_RETRIES, tailText, validateVerifyOptions, verifyDirectory, verifyRetryPrompt, verifyShell } from "../../../plugins/opencode/src/lib/verify.ts";
import { runVerifyCommand } from "../../promise-api/jobs.ts";

const PASS: VerifyRun = { passed: true, exitCode: 0, timedOut: false, output: "ok" };
const FAIL: VerifyRun = { passed: false, exitCode: 1, timedOut: false, output: "broken" };
const node = (code: string): string => `"${process.execPath.replaceAll("\\", "/")}" -e "${code}"`;

describe("validateVerifyOptions", () => {
  it("accepts a command with and without retries, at both ends of the range", () => {
    validateVerifyOptions({ verify: "npm test" });
    validateVerifyOptions({ verify: "npm test", "verify-retries": "0" });
    validateVerifyOptions({ verify: "npm test", "verify-retries": String(MAX_VERIFY_RETRIES) });
    validateVerifyOptions({});
  });

  it("refuses an empty command and retries that are not a whole number in range", () => {
    assert.throws(() => validateVerifyOptions({ verify: "   " }), usageError(/--verify needs a command/));
    assert.throws(() => validateVerifyOptions({ verify: "" }), usageError(/--verify needs a command/));
    for (const retries of ["-1", "11", "1.5", "many", ""]) {
      if (retries === "") continue;
      assert.throws(() => validateVerifyOptions({ verify: "x", "verify-retries": retries }), usageError(/whole number from 0 to 10/), retries);
    }
  });

  it("needs a command for retries unless the command may be inherited", () => {
    assert.throws(() => validateVerifyOptions({ "verify-retries": "2" }), usageError(/--verify-retries needs --verify/));
    validateVerifyOptions({ "verify-retries": "2" }, { requireCommand: false });
    assert.throws(() => validateVerifyOptions({ "verify-retries": "99" }, { requireCommand: false }), usageError(/from 0 to 10/));
  });
});

describe("verify text helpers", () => {
  it("keeps the end of a long output and trims trailing space", () => {
    assert.equal(tailText(null), "");
    assert.equal(tailText(undefined), "");
    assert.equal(tailText("done \n\n"), "done");
    assert.equal(tailText("abcdefghij", 4), "[... 6 characters cut ...]\nghij");
    assert.equal(tailText("abcd", 4), "abcd");
  });

  it("says how a run failed", () => {
    assert.equal(describeVerifyFailure("t", { ...FAIL, timedOut: true }), "`t` timed out");
    assert.equal(describeVerifyFailure("t", { ...FAIL, exitCode: null }), "`t` could not start");
    assert.equal(describeVerifyFailure("t", { ...FAIL, exitCode: 7 }), "`t` exited with code 7");
  });

  it("builds the retry prompt with the output, or a note when there is none", () => {
    const prompt = verifyRetryPrompt("npm test", FAIL, { attempt: 2, retries: 3 });
    assert.match(prompt, /Verification failed: `npm test` exited with code 1 after your changes \(retry 2 of 3\)\./);
    assert.match(prompt, /```\nbroken\n```/);
    assert.match(verifyRetryPrompt("npm test", { ...FAIL, output: "" }, { attempt: 1, retries: 1 }), /\(no output\)/);
  });

  it("runs commands through sh with a -c argument", () => {
    const spec = verifyShell("echo hi");
    assert.ok(spec.shell === (spec.args.length === 0));
    if (!spec.shell) assert.deepEqual(spec.args, ["-c", "echo hi"]);
  });
});

describe("verifyDirectory", () => {
  it("maps the folder the caller named into the job's folder", (t) => {
    const workspace = fs.realpathSync(createTmpDir("verify-dir-ws"));
    const directory = fs.realpathSync(createTmpDir("verify-dir-wt"));
    t.after(() => {
      cleanupTmpDir(workspace);
      cleanupTmpDir(directory);
    });
    fs.mkdirSync(path.join(workspace, "pkg", "app"), { recursive: true });
    fs.mkdirSync(path.join(directory, "pkg", "app"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "only-here"));
    fs.writeFileSync(path.join(workspace, "file.txt"), "x");
    fs.writeFileSync(path.join(directory, "file.txt"), "x");
    const outside = fs.realpathSync(createTmpDir("verify-dir-outside"));
    t.after(() => cleanupTmpDir(outside));

    const at = (flags: Readonly<Record<string, unknown>>) => verifyDirectory({ workspace, directory, flags });
    assert.equal(verifyDirectory({ workspace, directory }), directory, "no flags");
    assert.equal(at({}), directory);
    assert.equal(at({ cwd: "  " }), directory, "blank");
    assert.equal(at({ cwd: 4 }), directory, "not a string");
    assert.equal(at({ cwd: path.join(workspace, "missing") }), directory, "does not exist");
    assert.equal(at({ cwd: workspace }), directory, "the workspace root");
    assert.equal(at({ cwd: outside }), directory, "outside the workspace");
    assert.equal(at({ cwd: path.join(workspace, "pkg", "app") }), path.join(directory, "pkg", "app"));
    assert.equal(at({ workspace: path.join(workspace, "pkg") }), path.join(directory, "pkg"), "--workspace names it too");
    assert.equal(at({ cwd: path.join(workspace, "only-here") }), directory, "the folder is not in the job's folder");
    assert.equal(at({ cwd: path.join(workspace, "file.txt") }), directory, "a file is not a folder");
  });
});

describe("runVerifyCommand", () => {
  it("passes on exit 0 and keeps the output of both streams", async () => {
    const run = await runVerifyCommand(node("console.log('out');console.error('err')"), { cwd: process.cwd() });
    assert.equal(run.passed, true);
    assert.equal(run.exitCode, 0);
    assert.match(run.output, /out/);
    assert.match(run.output, /err/);
  });

  it("fails on a non-zero exit with its code", async () => {
    const run = await runVerifyCommand(node("process.exit(3)"), { cwd: process.cwd() });
    assert.deepEqual([run.passed, run.exitCode, run.timedOut], [false, 3, false]);
  });

  it("sets CI for the command unless the caller has it", async () => {
    const run = await runVerifyCommand(node("console.log('CI='+process.env.CI)"), { cwd: process.cwd() });
    assert.match(run.output, /CI=/);
  });

  it("keeps only the end of a very long output", async () => {
    const run = await runVerifyCommand(node("process.stdout.write('x'.repeat(100000)+'END')"), { cwd: process.cwd() });
    assert.ok(run.output.length < 9_000);
    assert.match(run.output, /characters cut/);
    assert.ok(run.output.endsWith("END"));
  });

  it("stops a command that runs past the timeout and says so", async () => {
    const run = await runVerifyCommand(node("setTimeout(()=>{},30000)"), { cwd: process.cwd(), timeoutMs: 300 });
    assert.equal(run.passed, false);
    assert.equal(run.timedOut, true);
    assert.match(run.output, /Timed out after 0s\./);
  });

  it("reports a command that cannot start in a missing folder", async () => {
    const run = await runVerifyCommand("echo hi", { cwd: path.join(process.cwd(), "no-such-folder-xyz") });
    assert.equal(run.passed, false);
    assert.equal(run.exitCode, null);
    assert.ok(run.output.length > 0);
  });

  it("rejects at once with an aborted signal, and kills a running command on abort", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop now"));
    await assert.rejects(runVerifyCommand("echo hi", { cwd: process.cwd(), signal: controller.signal }), /stop now/);

    const running = new AbortController();
    const pending = runVerifyCommand(node("setTimeout(()=>{},30000)"), { cwd: process.cwd(), signal: running.signal });
    setTimeout(() => running.abort(new Error("cancelled")), 200);
    await assert.rejects(pending, /cancelled/);

    const plain = new AbortController();
    const second = runVerifyCommand(node("setTimeout(()=>{},30000)"), { cwd: process.cwd(), signal: plain.signal });
    setTimeout(() => plain.abort("a reason"), 200);
    await assert.rejects(second, /a reason/);
  });
});

interface Script {
  readonly retries: number;
  readonly runs?: ReadonlyArray<VerifyRun | Error>;
  readonly fix?: (attempt: number, signal: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly starting?: (attempt: number) => void;
  readonly finished?: (attempt: number, run: VerifyRun) => void;
}

function scripted({ retries, runs = [FAIL], fix, signal, starting, finished }: Script) {
  const events: string[] = [];
  let next = 0;
  const steps: VerifySteps = {
    cmd: "npm test",
    retries,
    run: async (runSignal) => {
      const step = runs[Math.min(next++, runs.length - 1)] ?? FAIL;
      events.push(`run ${next}`);
      if (step instanceof Error) throw step;
      if (runSignal.aborted) throw new Error("run aborted");
      return step;
    },
    starting: (attempt) => {
      events.push(`start ${attempt}`);
      starting?.(attempt);
    },
    finished: (attempt, run) => {
      events.push(`${run.passed ? "pass" : "fail"} ${attempt}`);
      finished?.(attempt, run);
    },
    fix: async (_run, attempt, fixSignal) => {
      events.push(`fix ${attempt}`);
      await fix?.(attempt, fixSignal);
    },
    ...(signal ? { signal } : {}),
  };
  return { steps, events };
}

describe("verifyLoop edge cases", () => {
  it("ends with a failure of its own when the run throws, and keeps going no further", async () => {
    const { steps, events } = scripted({ retries: 3, runs: [new Error("spawn exploded")] });
    const outcome = await Effect.runPromise(verifyLoop(steps));
    assert.equal(outcome.failure?.message, "spawn exploded");
    assert.deepEqual([outcome.interrupted, outcome.retried], [true, false]);
    assert.deepEqual(events, ["start 1", "run 1"]);
  });

  it("ends as interrupted when the fix-up turn fails, with the earlier runs counted", async () => {
    const { steps, events } = scripted({ retries: 3, fix: () => Promise.reject(new Error("prompt rejected")) });
    const outcome = await Effect.runPromise(verifyLoop(steps));
    assert.equal(outcome.failure?.message, "prompt rejected");
    assert.deepEqual([outcome.interrupted, outcome.retried], [true, true]);
    assert.deepEqual(events, ["start 1", "run 1", "fail 1", "fix 1"]);
  });

  it("fails when a progress callback throws", async () => {
    const starting = scripted({ retries: 0, starting: () => { throw new Error("log failed"); } });
    assert.equal((await Effect.runPromise(verifyLoop(starting.steps))).failure?.message, "log failed");
    const finished = scripted({ retries: 0, runs: [PASS], finished: () => { throw new Error("record failed"); } });
    const outcome = await Effect.runPromise(verifyLoop(finished.steps));
    assert.deepEqual([outcome.failure?.message, outcome.interrupted], ["record failed", true]);
  });

  it("stops at once when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("job cancelled"));
    const { steps } = scripted({ retries: 2, runs: [PASS] });
    const outcome = await Effect.runPromise(verifyLoop({ ...steps, signal: controller.signal }));
    assert.equal(outcome.failure?.message, "job cancelled");
    assert.equal(outcome.interrupted, true);
  });

  it("aborts the running fix-up turn when the signal fires, and waits for it to settle", async () => {
    const controller = new AbortController();
    let sawAbort = false;
    const { steps } = scripted({
      retries: 2,
      fix: (_attempt, signal) => new Promise<void>((resolve) => {
        setTimeout(() => controller.abort(new Error("budget stop")), 20);
        signal.addEventListener("abort", () => {
          sawAbort = true;
          resolve();
        });
      }),
      signal: controller.signal,
    });
    const outcome = await Effect.runPromise(verifyLoop(steps));
    assert.equal(sawAbort, true);
    assert.equal(outcome.failure?.message, "budget stop");
    assert.equal(outcome.interrupted, true);
  });

  it("passes after retries and reports each attempt number", async () => {
    const seen: number[] = [];
    const { steps } = scripted({ retries: MAX_VERIFY_RETRIES, runs: [FAIL, FAIL, FAIL, PASS], finished: (attempt) => void seen.push(attempt) });
    const outcome = await Effect.runPromise(verifyLoop(steps));
    assert.deepEqual(outcome, { failure: null, interrupted: false, retried: true });
    assert.deepEqual(seen, [1, 2, 3, 4]);
  });
});

describe("runVerifyCommand edge cases", () => {
  it("fails a command the platform refuses to start", async () => {
    const run = await runVerifyCommand("echo \u0000x", { cwd: process.cwd() });
    assert.equal(run.passed, false);
    assert.equal(run.exitCode, null);
    assert.match(run.output, /\S/);
  });

  it("keeps the CI value the caller has, and sets 1 otherwise", async () => {
    const saved = process.env["CI"];
    try {
      process.env["CI"] = "custom";
      assert.match((await runVerifyCommand(node("console.log('CI='+process.env.CI)"), { cwd: process.cwd() })).output, /CI=custom/);
      delete process.env["CI"];
      assert.match((await runVerifyCommand(node("console.log('CI='+process.env.CI)"), { cwd: process.cwd() })).output, /CI=1/);
    } finally {
      if (saved === undefined) delete process.env["CI"];
      else process.env["CI"] = saved;
    }
  });

  it("kills the command but leaves the process to the command runtime when the worker is told to stop", async (t) => {
    const exits: Array<number | undefined> = [];
    const realExit = process.exit;
    process.exit = ((code?: number) => {
      exits.push(code);
    }) as typeof process.exit;
    try {
      const listening = process.listenerCount("SIGTERM");
      const dir = createTmpDir("verify-stop");
      t.after(() => cleanupTmpDir(dir));
      const started = path.join(dir, "started").replaceAll("\\", "/");
      const pending = runVerifyCommand(node(`require('fs').writeFileSync('${started}','');setTimeout(()=>{},30000)`), { cwd: process.cwd() });
      await waitFor("the stop handler", () => process.listenerCount("SIGTERM") > listening);
      await waitFor("the command to start", () => fs.existsSync(started));
      process.emit("SIGTERM");
      const run = await pending;
      assert.equal(run.passed, false);
      assert.equal(process.listenerCount("SIGTERM"), listening, "the handler is removed once the command ended");
    } finally {
      process.exit = realExit;
    }
    assert.deepEqual(exits, []);
  });

  it("ends soon after the command exits even when a process it started keeps the output pipes open", async () => {
    const holder = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},8000)'],{stdio:'inherit',detached:true}).unref()";
    const startedAt = Date.now();
    const run = await runVerifyCommand(node(holder), { cwd: process.cwd() });
    assert.equal(run.passed, true, run.output);
    assert.ok(Date.now() - startedAt < 6_000, "the run did not wait for the background process");
  });

  it("falls back to the platform shell when sh is not on the PATH", { skip: process.platform !== "win32" && "sh is /bin/sh here" }, (t) => {
    const empty = createTmpDir("verify-no-sh");
    t.after(() => cleanupTmpDir(empty));
    const saved = { PATH: process.env["PATH"], Path: process.env["Path"] };
    t.after(() => {
      if (saved.PATH !== undefined) process.env["PATH"] = saved.PATH;
      if (saved.Path !== undefined) process.env["Path"] = saved.Path;
    });
    process.env["PATH"] = empty;
    process.env["Path"] = empty;
    assert.deepEqual(verifyShell("echo hi"), { command: "echo hi", args: [], shell: true });
  });
});
