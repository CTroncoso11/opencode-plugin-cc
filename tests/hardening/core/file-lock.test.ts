import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import {
  isStaleLock, keepLockFresh, LOCK_ACQUIRE_TIMEOUT_MS, lockRetryDelayMs, lockTimeoutMessage, releaseLock, releaseOwnLock, tryAcquireLock, withFileLock,
} from "../../../plugins/opencode/src/lib/file-lock.ts";
import { lockFile } from "../../../plugins/opencode/src/core/services/FileLock.ts";
import { LockTimeoutError } from "../../../plugins/opencode/src/core/errors.ts";
import { tempDir } from "./harness.ts";
import { waitFor } from "../../support.ts";

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  assert.ok(child.pid);
  return child.pid;
}

const age = (file: string, ms: number): void => {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(file, when, when);
};

const lockIn = (t: TestContext): string => path.join(tempDir(t), "nested", "state.json.lock");

test("a free lock is acquired, records our pid and is released", (t) => {
  const lock = lockIn(t);
  assert.deepEqual(tryAcquireLock(lock), { kind: "acquired" });
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  releaseLock(lock);
  assert.equal(fs.existsSync(lock), false);
  releaseLock(lock);
});

test("a lock held by a live process is reported with its holder", (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  const attempt = tryAcquireLock(lock);
  assert.equal(attempt.kind, "held");
  assert.ok(attempt.kind === "held" && attempt.holder?.pid === process.pid && attempt.holder.ageMs < 2_000);
});

test("a lock of a dead process is taken over once it is old enough", async (t) => {
  const lock = lockIn(t);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(await deadPid()));
  assert.equal(tryAcquireLock(lock).kind, "held", "a fresh lock is never broken");
  age(lock, 3_000);
  assert.deepEqual(tryAcquireLock(lock), { kind: "retry" });
  assert.deepEqual(tryAcquireLock(lock), { kind: "acquired" });
});

test("a lock of a live process stays until it is very old", (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  age(lock, 10_000);
  assert.equal(tryAcquireLock(lock).kind, "held");
  age(lock, 25_000);
  assert.deepEqual(tryAcquireLock(lock), { kind: "retry" });
});

test("a lock without a readable pid is an unknown holder", (t) => {
  const lock = lockIn(t);
  fs.mkdirSync(lock, { recursive: true });
  const attempt = tryAcquireLock(lock);
  assert.ok(attempt.kind === "held" && attempt.holder !== null && attempt.holder.pid === null);
  assert.match(lockTimeoutMessage(lock, attempt.holder), /held by pid unknown/);
  assert.match(lockTimeoutMessage(lock, null), /held by pid unknown/);
  assert.match(lockTimeoutMessage(lock, { pid: 12, ageMs: 1 }), /held by pid 12/);
});

test("an old stale lock is kept while another breaker holds the break lock, which is cleared when old", (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  age(lock, 25_000);
  const breaker = `${lock}.break`;
  fs.writeFileSync(breaker, "other");
  assert.equal(tryAcquireLock(lock).kind, "held");
  assert.equal(fs.existsSync(breaker), true);
  age(breaker, 6_000);
  assert.equal(tryAcquireLock(lock).kind, "held");
  assert.equal(fs.existsSync(breaker), false);
  assert.deepEqual(tryAcquireLock(lock), { kind: "retry" });
});

test("an error other than a held lock is thrown", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "file");
  fs.writeFileSync(file, "x");
  assert.throws(() => tryAcquireLock(path.join(file, "child.lock")));
});

test("the retry delay stays short and random", () => {
  for (let i = 0; i < 50; i++) {
    const delay = lockRetryDelayMs();
    assert.ok(delay >= 5 && delay < 25);
  }
});

test("withFileLock returns the result and releases the lock when the callback throws", (t) => {
  const lock = lockIn(t);
  assert.equal(withFileLock(lock, () => 42), 42);
  assert.equal(fs.existsSync(lock), false);
  assert.throws(() => withFileLock(lock, () => {
    throw new Error("inside");
  }), /inside/);
  assert.equal(fs.existsSync(lock), false);
});

test("withFileLock gives up after the acquire timeout and names the holder", (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  const start = Date.now();
  const breaker = `${lock}.break`;
  fs.writeFileSync(breaker, "other");
  const future = new Date(start + 600_000);
  fs.utimesSync(breaker, future, future);
  let calls = 0;
  t.mock.method(Date, "now", () => start + (calls++ > 4 ? LOCK_ACQUIRE_TIMEOUT_MS + 1_000 : 0));
  assert.throws(() => withFileLock(lock, () => "never"), new RegExp(`Timed out waiting for the lock .* \\(held by pid ${process.pid}\\)`));
});

test("withFileLock waits for another process to release the lock and then runs", async (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  const releaser = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").rmSync(${JSON.stringify(lock)}), 200); console.log("armed")`], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => releaser.kill());
  await new Promise<void>((resolve) => releaser.stdout.once("data", () => resolve()));
  const exited = new Promise<number | null>((resolve) => releaser.once("exit", resolve));
  assert.equal(withFileLock(lock, () => "ran"), "ran");
  assert.equal(await exited, 0, "the other process released the lock before this one ran");
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));

test("lockFile holds the lock for the life of the scope", async (t) => {
  const lock = lockIn(t);
  await run(Effect.gen(function* () {
    yield* lockFile(lock);
    assert.equal(fs.existsSync(lock), true);
  }));
  assert.equal(fs.existsSync(lock), false);
});

test("lockFile releases the lock when the scoped work fails", async (t) => {
  const lock = lockIn(t);
  const exit = await Effect.runPromise(Effect.exit(Effect.scoped(Effect.gen(function* () {
    yield* lockFile(lock);
    return yield* Effect.fail("work failed");
  }))).pipe(Effect.provide(TestClock.layer())));
  assert.ok(Exit.isFailure(exit));
  assert.equal(fs.existsSync(lock), false);
});

test("a second lockFile waits for the first scope and then takes the lock", async (t) => {
  const lock = lockIn(t);
  const order: string[] = [];
  await Effect.runPromise(Effect.gen(function* () {
    const first = yield* Scope.make();
    yield* lockFile(lock).pipe(Scope.provide(first));
    const second = yield* Scope.make();
    const waiter = yield* Effect.forkChild(lockFile(lock).pipe(Scope.provide(second), Effect.tap(() => Effect.sync(() => order.push("second")))));
    yield* TestClock.adjust("200 millis");
    assert.deepEqual(order, []);
    yield* Scope.close(first, Exit.void);
    yield* TestClock.adjust("200 millis");
    yield* Fiber.join(waiter);
    assert.deepEqual(order, ["second"]);
    assert.equal(fs.existsSync(lock), true);
    yield* Scope.close(second, Exit.void);
    assert.equal(fs.existsSync(lock), false);
  }).pipe(Effect.provide(TestClock.layer())));
});

test("lockFile fails with a LockTimeoutError after 30 seconds of clock time", async (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  const breaker = `${lock}.break`;
  fs.writeFileSync(breaker, "other");
  const future = new Date(Date.now() + 3_600_000);
  fs.utimesSync(breaker, future, future);
  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(Effect.scoped(lockFile(lock))));
    yield* TestClock.adjust(`${LOCK_ACQUIRE_TIMEOUT_MS + 1_000} millis`);
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.ok(Exit.isFailure(exit));
  const failure = Exit.findErrorOption(exit);
  assert.ok(failure._tag === "Some" && failure.value instanceof LockTimeoutError);
  assert.equal(failure.value.path, lock);
  assert.match(failure.value.message, new RegExp(`held by pid ${process.pid}`));
  assert.equal(fs.existsSync(lock), true, "a timed-out waiter never removes the holder's lock");
});

test("interrupting a waiting lockFile leaves the holder's lock alone", async (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  const exit = await Effect.runPromise(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.scoped(lockFile(lock)));
    yield* TestClock.adjust("100 millis");
    yield* Fiber.interrupt(fiber);
    return yield* Fiber.await(fiber);
  }).pipe(Effect.provide(TestClock.layer())));
  assert.ok(Exit.isFailure(exit) && Exit.hasInterrupts(exit));
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  assert.equal(fs.existsSync(`${lock}.break`), false);
});

test("a stale lock is broken by lockFile after one retry", async (t) => {
  const lock = lockIn(t);
  tryAcquireLock(lock);
  age(lock, 25_000);
  await run(Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(lockFile(lock));
    yield* TestClock.adjust("50 millis");
    yield* Fiber.join(fiber);
    assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  }));
});

test("a long holder keeps its lock fresh, so it never looks stale", async (t) => {
  const lock = lockIn(t);
  assert.equal(tryAcquireLock(lock).kind, "acquired");
  age(lock, 60_000);
  assert.equal(isStaleLock(lock), true);
  const stop = keepLockFresh(lock, 10);
  t.after(stop);
  await waitFor("the renewed lock", () => !isStaleLock(lock));
  releaseLock(lock);
});

test("a holder releases only its own lock", (t) => {
  const lock = lockIn(t);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.pid + 1));
  releaseOwnLock(lock);
  assert.ok(fs.existsSync(lock));
  fs.writeFileSync(lock, String(process.pid));
  releaseOwnLock(lock);
  assert.equal(fs.existsSync(lock), false);
});
