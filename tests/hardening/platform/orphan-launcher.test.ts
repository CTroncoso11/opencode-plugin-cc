import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { isProcessAlive } from "../../../plugins/opencode/src/lib/process.ts";
import { availableRuntimes, eventually, runScript, SRC_ROOT, startScript, trickyDir } from "./helpers.ts";

const LAUNCHER = path.join(SRC_ROOT, "lib", "orphan-launcher.ts");
const KEEP_COVERAGE = { NODE_V8_COVERAGE: process.env["NODE_V8_COVERAGE"] ?? "" };
const spec = (value: unknown): string => JSON.stringify(value);

for (const runtime of availableRuntimes()) {
  describe(`orphan launcher (${runtime})`, () => {
    it("starts the process, prints its pid and exits with code 0 while the process keeps running", async (t) => {
      const dir = trickyDir(t, "orphan");
      const logFile = path.join(dir, "orphan ü.log");
      const launcher = startScript(t, runtime, LAUNCHER, [spec({ cmd: process.execPath, args: ["-e", "console.log('hello 日本'); setTimeout(() => {}, 2500)"], cwd: dir, logFile })], KEEP_COVERAGE);
      const pid = Number.parseInt(await launcher.firstLine, 10);
      assert.ok(pid > 0);
      assert.equal(await launcher.exited, 0);
      assert.equal(isProcessAlive(pid), true);
      await eventually(() => fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("hello 日本"));
      await eventually(() => !isProcessAlive(pid), 20_000);
    });

    it("starts a process without a folder or log file", async () => {
      const result = await runScript(runtime, LAUNCHER, [spec({ cmd: process.execPath, args: ["-e", "setTimeout(() => {}, 1500)"] })]);
      assert.equal(result.exitCode, 0, result.stderr);
      const pid = Number.parseInt(result.stdout, 10);
      await eventually(() => !isProcessAlive(pid), 20_000);
    });

    const invalid: ReadonlyArray<readonly [string, ReadonlyArray<string>, RegExp]> = [
      ["no spec", [], /JSON|Unexpected|parse/i],
      ["a spec that is not JSON", ["{nope"], /JSON|Unexpected|parse|property/i],
      ["a spec without a command", [spec({ args: [] })], /needs cmd and args/],
      ["a spec without arguments", [spec({ cmd: "x" })], /needs cmd and args/],
      ["arguments that are not strings", [spec({ cmd: "x", args: [1] })], /needs cmd and args/],
      ["a spec that is not an object", ["[]"], /needs cmd and args/],
      ["a null spec", ["null"], /needs cmd and args/],
    ];
    for (const [name, args, message] of invalid) {
      it(`fails with exit code 1 and a message for ${name}`, async () => {
        const result = await runScript(runtime, LAUNCHER, args);
        assert.equal(result.exitCode, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, message);
      });
    }

    it("fails when the command cannot be started", async (t) => {
      const dir = trickyDir(t, "orphan");
      const result = await runScript(runtime, LAUNCHER, [spec({ cmd: "definitely-not-a-command-xyz", args: [], cwd: dir })]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /ENOENT|not found|spawn/i);
    });

    it("fails when the log file cannot be opened", async (t) => {
      const dir = trickyDir(t, "orphan");
      const result = await runScript(runtime, LAUNCHER, [spec({ cmd: process.execPath, args: [], logFile: path.join(dir, "missing", "x.log") })]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /ENOENT/);
    });
  });
}
