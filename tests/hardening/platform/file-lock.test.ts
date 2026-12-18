import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { LockTimeoutError } from "../../../plugins/opencode/src/core/errors.ts";
import { lockFile } from "../../../plugins/opencode/src/core/services/FileLock.ts";
import {
  LOCK_ACQUIRE_TIMEOUT_MS, lockRetryDelayMs, lockTimeoutMessage, releaseLock, tryAcquireLock, withFileLock,
} from "../../../plugins/opencode/src/lib/file-lock.ts";
import { ageFile, availableRuntimes, deadPid, eventually, FIXTURES, startScript, trickyDir } from "./helpers.ts";

const lockIn = (t: TestContext): string => path.join(trickyDir(t, "lock"), "nested ü", "state.json.lock");
const sync = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));

describe("tryAcquireLock", () => {
  it("creates missing folders, writes this pid and is released by removing the file", (t) => {
    const lock = lockIn(t);
    assert.deepEqual(tryAcquireLock(lock), { kind: "acquired" });
    assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
    releaseLock(lock);
    assert.equal(fs.existsSync(lock), false);
    assert.doesNotThrow(() => releaseLock(lock));
  });

  it("reports the holder of a fresh lock", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    const attempt = tryAcquireLock(lock);
    assert.equal(attempt.kind, "held");
    assert.equal(attempt.kind === "held" ? attempt.holder?.pid : undefined, process.pid);
  });

  it("treats an empty or unreadable lock as an unknown holder", (t) => {
    const lock = lockIn(t);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
    const attempt = tryAcquireLock(lock);
    assert.equal(attempt.kind === "held" ? attempt.holder?.pid : "x", null);
    fs.rmSync(lock);
    fs.mkdirSync(lock);
    const directory = tryAcquireLock(lock);
    assert.equal(directory.kind === "held" ? directory.holder?.pid : "x", null);
  });

  it("keeps a lock of a dead process until it is older than 2 seconds", async (t) => {
    const lock = lockIn(t);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, String(await deadPid()));
    assert.equal(tryAcquireLock(lock).kind, "held");
    ageFile(lock, 1_900);
    assert.equal(tryAcquireLock(lock).kind, "held");
    ageFile(lock, 2_500);
    assert.deepEqual(tryAcquireLock(lock), { kind: "retry" });
    assert.deepEqual(tryAcquireLock(lock), { kind: "acquired" });
    assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  });

  it("keeps a lock of a live process until it is older than 20 seconds", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    ageFile(lock, 19_000);
    assert.equal(tryAcquireLock(lock).kind, "held");
    ageFile(lock, 21_000);
    assert.deepEqual(tryAcquireLock(lock), { kind: "retry" });
    assert.deepEqual(tryAcquireLock(lock), { kind: "acquired" });
  });

  it("breaks a stale lock whose content is not a pid after 20 seconds", (t) => {
    const lock = lockIn(t);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "garbage ü");
    ageFile(lock, 3_000);
    assert.equal(tryAcquireLock(lock).kind, "held");
    ageFile(lock, 25_000);
    assert.deepEqual(tryAcquireLock(lock), { kind: "retry" });
  });

  it("does not break a stale lock while another waiter holds the breaker, and removes an abandoned breaker", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    ageFile(lock, 30_000);
    fs.writeFileSync(`${lock}.break`, "");
    assert.equal(tryAcquireLock(lock).kind, "held");
    assert.equal(fs.existsSync(`${lock}.break`), true);
    ageFile(`${lock}.break`, 6_000);
    assert.equal(tryAcquireLock(lock).kind, "held");
    assert.equal(fs.existsSync(`${lock}.break`), false);
    assert.deepEqual(tryAcquireLock(lock), { kind: "retry" });
  });

  it("keeps a lock that another waiter replaced while this one was breaking it", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    ageFile(lock, 30_000);
    const original = fs.statSync;
    let calls = 0;
    t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === lock && ++calls === 2) fs.utimesSync(lock, new Date(), new Date());
      return original(...args);
    });
    assert.equal(tryAcquireLock(lock).kind, "held");
    assert.equal(fs.existsSync(lock), true);
    assert.equal(fs.existsSync(`${lock}.break`), false);
  });

  it("reports a lock that disappears between the create and the inspection as free to retry", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    const original = fs.statSync;
    t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === lock) fs.rmSync(lock);
      return original(...args);
    });
    const attempt = tryAcquireLock(lock);
    assert.deepEqual(attempt, { kind: "held", holder: null });
  });

  it("throws errors other than a held lock", (t) => {
    const dir = trickyDir(t, "lock");
    fs.writeFileSync(path.join(dir, "file"), "x");
    assert.throws(() => tryAcquireLock(path.join(dir, "file", "child.lock")), /ENOTDIR|EEXIST|EPERM|ENOENT/);
  });
});

describe("lock helpers", () => {
  it("names the holder in the timeout message", () => {
    assert.equal(lockTimeoutMessage("/x/y.lock", { pid: 12, ageMs: 1 }), "Timed out waiting for the lock /x/y.lock (held by pid 12).");
    assert.equal(lockTimeoutMessage("/x/y.lock", { pid: null, ageMs: 1 }), "Timed out waiting for the lock /x/y.lock (held by pid unknown).");
    assert.equal(lockTimeoutMessage("/x/y.lock", null), "Timed out waiting for the lock /x/y.lock (held by pid unknown).");
  });

  it("waits between 5 and 24 ms before a retry", () => {
    for (let i = 0; i < 200; i++) {
      const delay = lockRetryDelayMs();
      assert.ok(delay >= 5 && delay < 25 && Number.isInteger(delay), String(delay));
    }
  });
});

describe("withFileLock", () => {
  it("runs the function under the lock, returns its value and releases the lock", (t) => {
    const lock = lockIn(t);
    const value = withFileLock(lock, () => {
      assert.equal(fs.existsSync(lock), true);
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(fs.existsSync(lock), false);
  });

  it("releases the lock when the function throws", (t) => {
    const lock = lockIn(t);
    assert.throws(() => withFileLock(lock, () => {
      throw new Error("boom");
    }), /boom/);
    assert.equal(fs.existsSync(lock), false);
  });

  it("retries at once after breaking a stale lock", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    ageFile(lock, 30_000);
    assert.equal(withFileLock(lock, () => "ok"), "ok");
  });

  it("times out after 30 seconds on a lock that stays held, naming the holder", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    t.mock.method(Atomics, "wait", () => {
      now += 1_000;
      fs.utimesSync(lock, new Date(now), new Date(now));
      return "timed-out";
    });
    assert.throws(() => withFileLock(lock, () => "never"), new RegExp(`held by pid ${process.pid}`));
    assert.ok(now - 0 >= LOCK_ACQUIRE_TIMEOUT_MS);
    assert.equal(fs.existsSync(lock), true, "the other holder's lock stays");
  });

  it("does not release a lock it never took", (t) => {
    const lock = lockIn(t);
    tryAcquireLock(lock);
    let waits = 0;
    t.mock.method(Atomics, "wait", () => {
      if (++waits === 2) releaseLock(lock);
      return "timed-out";
    });
    assert.equal(withFileLock(lock, () => "ok"), "ok");
    assert.equal(waits, 2);
  });
});

describe("crash recovery", () => {
  for (const runtime of availableRuntimes()) {
    it(`a lock left by a killed ${runtime} process blocks only until it is stale, then another process takes it`, async (t) => {
      const lock = lockIn(t);
      const holder = startScript(t, runtime, path.join(FIXTURES, "hold-lock.ts"), [lock]);
      assert.equal(await holder.firstLine, "acquired");
      assert.equal(tryAcquireLock(lock).kind, "held");
      holder.child.kill("SIGKILL");
      await holder.exited;
      await eventually(() => fs.existsSync(lock));
      assert.equal(fs.existsSync(lock), true, "a killed holder cannot clean up");
      assert.equal(tryAcquireLock(lock).kind, "held", "too fresh to break");
      ageFile(lock, 2_500);
      assert.equal(withFileLock(lock, () => "recovered"), "recovered");
    });
  }

  it("a second process waits for the first and then acquires the lock", async (t) => {
    const lock = lockIn(t);
    const holder = startScript(t, "node", path.join(FIXTURES, "hold-lock.ts"), [lock]);
    assert.equal(await holder.firstLine, "acquired");
    const other = startScript(t, "node", path.join(FIXTURES, "hold-lock.ts"), [lock]);
    assert.equal(await other.firstLine, "held");
  });
});

describe("lockFile with TestClock", () => {
  const holdLock = (t: TestContext): string => {
    const lock = lockIn(t);
    assert.equal(tryAcquireLock(lock).kind, "acquired");
    return lock;
  };

  it("acquires a free lock and releases it when the scope closes", async (t) => {
    const lock = lockIn(t);
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* lockFile(lock);
      assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
    })));
    assert.equal(fs.existsSync(lock), false);
  });

  it("keeps retrying while the lock is held and acquires it as soon as it is free", async (t) => {
    const lock = holdLock(t);
    const exit = await Effect.runPromise(Effect.gen(function* () {
      const scope = yield* Scope.make();
      const fiber = yield* Effect.forkChild(lockFile(lock).pipe(Scope.provide(scope)));
      yield* TestClock.adjust("200 millis");
      assert.equal(fiber.pollUnsafe(), undefined, "still waiting while the lock is held");
      releaseLock(lock);
      yield* TestClock.adjust("50 millis");
      const result = yield* Fiber.await(fiber);
      const held = fs.existsSync(lock);
      yield* Scope.close(scope, Exit.void);
      return { result, held, afterClose: fs.existsSync(lock) };
    }).pipe(Effect.provide(TestClock.layer())));
    assert.equal(Exit.isSuccess(exit.result), true);
    assert.equal(exit.held, true);
    assert.equal(exit.afterClose, false);
  });

  it("fails with LockTimeoutError after 30 seconds of the clock, naming the holder and the path", async (t) => {
    const lock = holdLock(t);
    const frozen = fs.statSync(lock).mtimeMs;
    t.mock.method(Date, "now", () => frozen);
    const exit = await Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.scoped(lockFile(lock)));
      yield* TestClock.adjust(`${LOCK_ACQUIRE_TIMEOUT_MS + 1_000} millis`);
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(TestClock.layer())));
    assert.equal(Exit.isFailure(exit), true);
    const failure = Exit.isFailure(exit) ? exit.cause.reasons.map((reason) => (reason._tag === "Fail" ? reason.error : null)).find(Boolean) : null;
    assert.ok(failure instanceof LockTimeoutError);
    assert.equal(failure.path, lock);
    assert.match(failure.message, new RegExp(`held by pid ${process.pid}`));
    assert.equal(fs.existsSync(lock), true, "the holder's lock stays");
  });

  it("an interrupted waiter leaves the lock of the holder alone, and never takes the lock", async (t) => {
    const lock = holdLock(t);
    const frozen = fs.statSync(lock).mtimeMs;
    t.mock.method(Date, "now", () => frozen);
    await Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.scoped(lockFile(lock)));
      yield* TestClock.adjust("100 millis");
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(TestClock.layer())));
    assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
    await sync();
  });

  it("releases a held lock when the fiber that holds it is interrupted", async (t) => {
    const lock = lockIn(t);
    await Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.scoped(Effect.andThen(lockFile(lock), Effect.never)));
      yield* TestClock.adjust("10 millis");
      assert.equal(fs.existsSync(lock), true);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(TestClock.layer())));
    assert.equal(fs.existsSync(lock), false);
  });

  it("takes over the lock of a dead process after the stale delay", async (t) => {
    const lock = lockIn(t);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, String(await deadPid()));
    ageFile(lock, 5_000);
    await Effect.runPromise(Effect.gen(function* () {
      const scope = yield* Scope.make();
      const fiber = yield* Effect.forkChild(lockFile(lock).pipe(Scope.provide(scope)));
      yield* TestClock.adjust("50 millis");
      assert.equal(Exit.isSuccess(yield* Fiber.await(fiber)), true);
      assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(TestClock.layer())));
  });
});
