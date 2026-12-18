import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { StateError } from "../../../plugins/opencode/src/core/errors.ts";
import { appendFileLine, writeJsonAtomic } from "../../../plugins/opencode/src/core/fs.ts";
import {
  appendLine, ensureDir, isPathInside, isTransientFileError, jsonText, readJson, readJsonDetailed, realPathOrResolved, relativeDisplayPath,
  RETRY_ATTEMPTS, RETRY_DELAY_MS, sleepSync, tailLines, temporaryPath, writeJson,
} from "../../../plugins/opencode/src/lib/fs.ts";
import { IS_WINDOWS, trickyDir } from "./helpers.ts";

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated`), { code });

/** Make the first `failures` calls of an fs method throw `code`; later calls run the real method. */
function failTimes<K extends "readFileSync" | "renameSync" | "appendFileSync" | "writeFileSync">(t: TestContext, method: K, failures: number, code: string) {
  const original: (...args: never[]) => unknown = fs[method];
  let calls = 0;
  const mocked = t.mock.method(fs, method, (...args: never[]) => {
    if (calls++ < failures) throw errno(code);
    return original(...args);
  });
  return mocked;
}

/** Replace the thread sleep with a counter, so retries cost no real time. */
function countSleeps(t: TestContext): { readonly waits: number[] } {
  const waits: number[] = [];
  t.mock.method(Atomics, "wait", (_cell: Int32Array, _index: number, _value: number, ms?: number) => {
    waits.push(ms ?? 0);
    return "timed-out";
  });
  return { waits };
}

describe("sleepSync", () => {
  it("blocks for about the requested time", () => {
    const start = Date.now();
    sleepSync(30);
    assert.ok(Date.now() - start >= 25);
  });
});

describe("isTransientFileError", () => {
  it("accepts the codes Windows reports while another process holds a file", () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) assert.equal(isTransientFileError(errno(code)), true);
  });

  it("rejects other errors and values that are not errors", () => {
    for (const value of [errno("ENOENT"), errno("EEXIST"), new Error("x"), "EPERM", null, undefined, { code: 5 }]) assert.equal(isTransientFileError(value), false);
  });
});

describe("readJson and readJsonDetailed", () => {
  it("read a file in a folder with spaces and unicode", (t) => {
    const file = path.join(trickyDir(t, "json"), "ü file.json");
    fs.writeFileSync(file, '{"名前":"ü"}');
    assert.deepEqual(readJson(file), { 名前: "ü" });
    assert.deepEqual(readJsonDetailed(file), { exists: true, data: { 名前: "ü" } });
  });

  it("read a file with a UTF-8 byte order mark as invalid JSON, without throwing", (t) => {
    const file = path.join(trickyDir(t, "json"), "bom.json");
    fs.writeFileSync(file, "\uFEFF{}");
    assert.equal(readJson(file), null);
    assert.deepEqual(readJsonDetailed(file), { exists: true, invalid: true });
  });

  it("tell a missing file, an empty file and a truncated file apart", (t) => {
    const dir = trickyDir(t, "json");
    assert.equal(readJson(path.join(dir, "missing.json")), null);
    assert.deepEqual(readJsonDetailed(path.join(dir, "missing.json")), { exists: false });
    fs.writeFileSync(path.join(dir, "empty.json"), "");
    fs.writeFileSync(path.join(dir, "cut.json"), '{"a": [1, 2');
    assert.deepEqual(readJsonDetailed(path.join(dir, "empty.json")), { exists: true, invalid: true });
    assert.deepEqual(readJsonDetailed(path.join(dir, "cut.json")), { exists: true, invalid: true });
    assert.equal(readJson(path.join(dir, "cut.json")), null);
  });

  it("retry a transient read error and then succeed", (t) => {
    const file = path.join(trickyDir(t, "json"), "a.json");
    fs.writeFileSync(file, "[1]");
    const { waits } = countSleeps(t);
    failTimes(t, "readFileSync", 3, "EBUSY");
    assert.deepEqual(readJson(file), [1]);
    assert.deepEqual(waits, [RETRY_DELAY_MS, RETRY_DELAY_MS, RETRY_DELAY_MS]);
  });

  it("give up after the retry limit: readJson returns null, readJsonDetailed throws", (t) => {
    const file = path.join(trickyDir(t, "json"), "a.json");
    fs.writeFileSync(file, "[1]");
    const { waits } = countSleeps(t);
    const read = failTimes(t, "readFileSync", Infinity, "EPERM");
    assert.equal(readJson(file), null);
    assert.equal(read.mock.callCount(), RETRY_ATTEMPTS);
    assert.equal(waits.length, RETRY_ATTEMPTS - 1);
    assert.throws(() => readJsonDetailed(file), /EPERM/);
  });

  it("do not retry an error that is not transient", (t) => {
    const file = path.join(trickyDir(t, "json"), "a.json");
    fs.mkdirSync(file);
    const { waits } = countSleeps(t);
    assert.equal(readJson(file), null);
    assert.throws(() => readJsonDetailed(file), /EISDIR/);
    assert.deepEqual(waits, []);
  });
});

describe("jsonText and temporaryPath", () => {
  it("formats with two spaces and a final newline", () => {
    assert.equal(jsonText({ a: [1] }), '{\n  "a": [\n    1\n  ]\n}\n');
  });

  it("names a temporary file next to the target, unique per call and per process", () => {
    const first = temporaryPath("/x/a b.json");
    assert.notEqual(first, temporaryPath("/x/a b.json"));
    assert.match(first, new RegExp(`^/x/a b\\.json\\.${process.pid}\\.[0-9a-f-]{36}\\.tmp$`));
  });
});

describe("writeJson", () => {
  it("creates missing folders and writes atomically, leaving no temporary file", (t) => {
    const file = path.join(trickyDir(t, "w"), "a ü", "b 日本", "state.json");
    writeJson(file, { ok: true });
    assert.deepEqual(readJson(file), { ok: true });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["state.json"]);
  });

  it("replaces an existing file", (t) => {
    const file = path.join(trickyDir(t, "w"), "state.json");
    writeJson(file, { v: 1 });
    writeJson(file, { v: 2 });
    assert.deepEqual(readJson(file), { v: 2 });
  });

  it("retries a transient rename error", (t) => {
    const file = path.join(trickyDir(t, "w"), "state.json");
    const { waits } = countSleeps(t);
    failTimes(t, "renameSync", 5, "EPERM");
    writeJson(file, { ok: 1 });
    assert.equal(waits.length, 5);
    assert.deepEqual(readJson(file), { ok: 1 });
  });

  it("removes the temporary file and throws when the rename keeps failing", (t) => {
    const dir = trickyDir(t, "w");
    const file = path.join(dir, "state.json");
    countSleeps(t);
    failTimes(t, "renameSync", Infinity, "EACCES");
    assert.throws(() => writeJson(file, { ok: 1 }), /EACCES/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it("removes the temporary file and throws when the write fails", (t) => {
    const dir = trickyDir(t, "w");
    failTimes(t, "writeFileSync", 1, "ENOSPC");
    assert.throws(() => writeJson(path.join(dir, "state.json"), {}), /ENOSPC/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it("throws when the target is a directory", (t) => {
    const dir = trickyDir(t, "w");
    fs.mkdirSync(path.join(dir, "state.json"));
    countSleeps(t);
    assert.throws(() => writeJson(path.join(dir, "state.json"), {}), /EISDIR|EPERM|EACCES|ENOTEMPTY/);
    assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  });
});

describe("ensureDir, appendLine and tailLines", () => {
  it("ensureDir is idempotent and creates nested folders", (t) => {
    const dir = path.join(trickyDir(t, "d"), "a b", "c ü");
    ensureDir(dir);
    ensureDir(dir);
    assert.equal(fs.statSync(dir).isDirectory(), true);
  });

  it("appends lines and returns the last non-empty ones", (t) => {
    const file = path.join(trickyDir(t, "d"), "logs ü", "job.log");
    for (const line of ["one", "", "two", "three ü"]) appendLine(file, line);
    assert.deepEqual(tailLines(file, 2), ["two", "three ü"]);
    assert.deepEqual(tailLines(file), ["one", "two", "three ü"]);
  });

  it("returns no lines for a missing file or a directory", (t) => {
    const dir = trickyDir(t, "d");
    assert.deepEqual(tailLines(path.join(dir, "missing.log")), []);
    assert.deepEqual(tailLines(dir), []);
  });

  it("keeps Windows line endings readable", (t) => {
    const file = path.join(trickyDir(t, "d"), "crlf.log");
    fs.writeFileSync(file, "a\r\nb\r\n");
    assert.deepEqual(tailLines(file), ["a\r", "b\r"]);
  });
});

describe("path helpers", () => {
  it("isPathInside accepts the root and descendants and rejects siblings, parents and prefixes", () => {
    const root = path.resolve("/work/my repo");
    assert.equal(isPathInside(root, root), true);
    assert.equal(isPathInside(root, path.join(root, "a", "b ü")), true);
    assert.equal(isPathInside(root, path.join(root, "..", "other")), false);
    assert.equal(isPathInside(root, path.resolve("/work")), false);
    assert.equal(isPathInside(root, `${root}-sibling`), false);
    assert.equal(isPathInside(root, path.join(root, "..x", "y")), true);
  });

  it("isPathInside rejects another drive on Windows", { skip: !IS_WINDOWS && "drives are Windows only" }, () => {
    assert.equal(isPathInside("C:\\work", "D:\\work\\a"), false);
    assert.equal(isPathInside("C:\\Work", "c:\\work\\a"), true);
  });

  it("relativeDisplayPath uses forward slashes and a dot for the root", () => {
    const root = path.resolve("/work/my repo");
    assert.equal(relativeDisplayPath(root, root), ".");
    assert.equal(relativeDisplayPath(root, path.join(root, "a b", "ü.ts")), "a b/ü.ts");
    assert.equal(relativeDisplayPath(root, path.resolve("/work/x")), "../x");
  });

  it("realPathOrResolved resolves existing paths and falls back to the resolved path", (t) => {
    const dir = trickyDir(t, "real");
    assert.equal(realPathOrResolved(dir), fs.realpathSync.native(dir));
    const missing = path.join(dir, "missing", "..", "gone");
    assert.equal(realPathOrResolved(missing), path.join(dir, "gone"));
  });

  it("realPathOrResolved follows a symbolic link", (t) => {
    const dir = trickyDir(t, "real");
    const target = path.join(dir, "target ü");
    fs.mkdirSync(target);
    const link = path.join(dir, "link");
    try {
      fs.symlinkSync(target, link, "junction");
    } catch {
      t.skip("symbolic links are not allowed here");
      return;
    }
    assert.equal(realPathOrResolved(link), fs.realpathSync.native(target));
  });
});

describe("core file writes with TestClock", () => {
  const run = <A>(program: Effect.Effect<A, StateError>, drive: Effect.Effect<void> = Effect.void) =>
    Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program);
      yield* drive;
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(TestClock.layer())));

  const failureOf = (exit: Exit.Exit<unknown, StateError>): StateError | undefined =>
    Exit.isFailure(exit) ? exit.cause.reasons.flatMap((reason) => (reason._tag === "Fail" ? [reason.error] : []))[0] : undefined;

  it("writeJsonAtomic writes a file and creates folders", async (t) => {
    const file = path.join(trickyDir(t, "core"), "a ü", "state.json");
    const exit = await run(writeJsonAtomic(file, { n: 1 }));
    assert.equal(Exit.isSuccess(exit), true);
    assert.deepEqual(readJson(file), { n: 1 });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["state.json"]);
  });

  it("writeJsonAtomic retries a transient rename error every 25 ms of the clock", async (t) => {
    const file = path.join(trickyDir(t, "core"), "state.json");
    const rename = failTimes(t, "renameSync", 3, "EPERM");
    await Effect.runPromise(Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(writeJsonAtomic(file, { n: 2 }));
      yield* TestClock.adjust("24 millis");
      assert.equal(rename.mock.callCount(), 1, "the first retry waits 25 ms");
      assert.equal(fiber.pollUnsafe(), undefined);
      yield* TestClock.adjust("1 millis");
      assert.equal(rename.mock.callCount(), 2);
      yield* TestClock.adjust("50 millis");
      assert.equal(Exit.isSuccess(yield* Fiber.await(fiber)), true);
      assert.equal(rename.mock.callCount(), 4);
    }).pipe(Effect.provide(TestClock.layer())));
    assert.deepEqual(readJson(file), { n: 2 });
  });

  it("writeJsonAtomic gives up with a StateError after the retry limit and removes its temporary file", async (t) => {
    const dir = trickyDir(t, "core");
    const rename = failTimes(t, "renameSync", Infinity, "EBUSY");
    const exit = await run(writeJsonAtomic(path.join(dir, "state.json"), {}), TestClock.adjust(`${RETRY_ATTEMPTS * RETRY_DELAY_MS * 2} millis`));
    const error = failureOf(exit);
    assert.ok(error instanceof StateError);
    assert.match(error.message, /EBUSY/);
    assert.equal(rename.mock.callCount(), RETRY_ATTEMPTS);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it("writeJsonAtomic does not retry an error that is not transient", async (t) => {
    const dir = trickyDir(t, "core");
    const rename = failTimes(t, "renameSync", Infinity, "ENOSPC");
    const exit = await run(writeJsonAtomic(path.join(dir, "state.json"), {}));
    assert.ok(failureOf(exit) instanceof StateError);
    assert.equal(rename.mock.callCount(), 1);
  });

  it("writeJsonAtomic fails with a StateError when the folder cannot be created", async (t) => {
    const dir = trickyDir(t, "core");
    fs.writeFileSync(path.join(dir, "file"), "x");
    const exit = await run(writeJsonAtomic(path.join(dir, "file", "state.json"), {}));
    assert.ok(failureOf(exit) instanceof StateError);
  });

  it("appendFileLine appends lines and creates the folder", async (t) => {
    const file = path.join(trickyDir(t, "core"), "logs ü", "job.log");
    await run(appendFileLine(file, "one"));
    await run(appendFileLine(file, "two"));
    assert.equal(fs.readFileSync(file, "utf8"), "one\ntwo\n");
  });

  it("appendFileLine retries a transient error and fails with a StateError for a lasting one", async (t) => {
    const file = path.join(trickyDir(t, "core"), "job.log");
    failTimes(t, "appendFileSync", 2, "EBUSY");
    const exit = await run(appendFileLine(file, "x"), TestClock.adjust("100 millis"));
    assert.equal(Exit.isSuccess(exit), true);
    assert.equal(fs.readFileSync(file, "utf8"), "x\n");
    t.mock.restoreAll();
    fs.mkdirSync(path.join(path.dirname(file), "dir.log"));
    const bad = await run(appendFileLine(path.join(path.dirname(file), "dir.log"), "x"));
    assert.ok(failureOf(bad) instanceof StateError);
  });
});
