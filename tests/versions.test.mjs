import assert from "node:assert/strict";
import { test } from "node:test";
import { versionProblems } from "../scripts/check-versions.mjs";

test("every manifest and lockfile has the same plugin version", () => {
  assert.deepEqual(versionProblems(), []);
});

test("a release tag must be v<version>", () => {
  assert.equal(versionProblems("v0.0.0-nope").length, 1);
});
