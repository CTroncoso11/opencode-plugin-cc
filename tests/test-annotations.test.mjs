import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";

const SCRIPT = path.resolve("scripts/test-annotations.mjs");

function annotate(t, name, content) {
  const dir = createTmpDir("opencode-annotations");
  t.after(() => cleanupTmpDir(dir));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  const result = spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split("\n");
}

const TAP = `TAP version 13
# Subtest: passes
ok 1 - passes
  ---
  duration_ms: 1
  ...
# Subtest: fails: with, commas
not ok 2 - fails: with, commas
  ---
  duration_ms: 2
  location: 'D:\\\\a\\\\repo\\\\tests\\\\hardening\\\\x.test.ts:4:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    1 !== 2
  code: 'ERR_ASSERTION'
  ...
# Subtest: group
not ok 3 - group
  ---
  location: '/home/runner/work/repo/tests/x.test.ts:9:1'
  failureType: 'subtestsFailed'
  ...
`;

const SPEC = `✔ passes (0.5ms)
✖ fails (1.2ms)
ℹ tests 2

✖ failing tests:

test at tests/sub/x.test.mjs:4:1
✖ fails (1.2ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  1 !== 2
`;

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="1">
  <testsuite name="tests\\x.test.ts" file="tests\\x.test.ts" tests="3" failures="1">
    <testcase name="passes" classname="" file="tests\\x.test.ts" line="3" />
    <testcase name="reads &quot;a&quot; &amp; b" classname="group" file="tests\\x.test.ts" line="5">
      <failure type="Error" message="boom">Error: boom&#10;second &lt;line&gt;&#10;</failure>
    </testcase>
    <testcase name="also passes" classname="" file="tests\\x.test.ts" line="7"></testcase>
  </testsuite>
</testsuites>
`;

test("annotates the failed tests of a TAP log, without parents of failed subtests", (t) => {
  const lines = annotate(t, "test.log", TAP);
  assert.deepEqual(lines.at(-1), "1 failed test(s) annotated.");
  assert.match(lines[0] ?? "", /^::error file=tests\/hardening\/x\.test\.ts,line=4,title=fails%3A with%2C commas::/);
  assert.match(lines[0] ?? "", /Expected values to be strictly equal:%0A1 !== 2/);
});

test("annotates the failed tests of a spec reporter log", (t) => {
  const lines = annotate(t, "test.log", SPEC);
  assert.deepEqual(lines, [
    "::error file=tests/sub/x.test.mjs,line=4,title=fails::AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:%0A1 !== 2",
    "1 failed test(s) annotated.",
  ]);
});

test("annotates only the failed test cases of a bun JUnit report and decodes XML", (t) => {
  const lines = annotate(t, "bun-junit.xml", JUNIT);
  assert.deepEqual(lines, [
    "::error file=tests/x.test.ts,line=5,title=group > reads \"a\" & b::Error: boom%0Asecond <line>",
    "1 failed test(s) annotated.",
  ]);
});

test("a log without failures annotates nothing, and a missing argument is a usage error", (t) => {
  assert.deepEqual(annotate(t, "test.log", "ok 1 - passes\n"), ["0 failed test(s) annotated."]);
  const result = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(result.status, 3);
  assert.match(result.stderr, /usage/);
});
