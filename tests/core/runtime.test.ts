import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";

const FIXTURE = path.resolve("tests/core/fixtures/interrupted-command.ts");
const NODE_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

test("a signal runs the finalizers, then ends the process by the same signal", () => {
  const flags = process.versions.bun ? [] : NODE_FLAGS;
  const child = spawnSync(process.execPath, [...flags, FIXTURE], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.stdout, "released\n");
  assert.doesNotMatch(child.stderr, /interrupted/);
  if (process.platform === "win32") assert.notEqual(child.status, 0);
  else assert.equal(child.signal, "SIGINT");
});
