import assert from "node:assert/strict";
import { test } from "node:test";
import { listJobHooks } from "../plugins/opencode/src/lib/job-hooks.ts";
import { listReportSections } from "../plugins/opencode/src/lib/render.ts";
import * as progressShim from "../plugins/opencode/scripts/lib/progress.mjs";
import * as pruneShim from "../plugins/opencode/scripts/lib/prune.mjs";
import * as sessionDiffShim from "../plugins/opencode/scripts/lib/session-diff.mjs";
import * as sessionEventsShim from "../plugins/opencode/scripts/lib/session-events.mjs";
import * as versionCheckShim from "../plugins/opencode/scripts/lib/version-check.mjs";
import * as progress from "../plugins/opencode/src/lib/progress.ts";
import * as prune from "../plugins/opencode/src/lib/prune.ts";
import * as sessionDiff from "../plugins/opencode/src/lib/session-diff.ts";
import * as sessionEvents from "../plugins/opencode/src/lib/session-events.ts";
import * as versionCheck from "../plugins/opencode/src/lib/version-check.ts";
import "../plugins/opencode/scripts/lib/job-hooks/runtime.mjs";
import "../plugins/opencode/scripts/lib/report-sections/runtime.mjs";

const SHIMS: ReadonlyArray<readonly [string, object, object, ReadonlyArray<string>]> = [
  ["progress", progressShim, progress, [
    "collectProgress", "describeActivity", "describeBackgroundJobs", "describeProgress", "fetchBackgroundJobs", "hasRunningBackgroundJobs",
    "mergeBackgroundJobs", "messageReader", "progressFromUsage", "refreshBackgroundJobs",
  ]],
  ["prune", pruneShim, prune, ["autoPrune", "pruneWorkspace", "retentionFor", "selectJobsToKeep"]],
  ["session-diff", sessionDiffShim, sessionDiff, ["formatDiffStat", "jobChanges", "patchLines", "sessionDiffChanges", "toolChangedFiles", "toolChanges", "turnRange"]],
  ["session-events", sessionEventsShim, sessionEvents, ["EVENT_FALLBACK_POLL_MS", "eventSessionId", "watchSession"]],
  ["version-check", versionCheckShim, versionCheck, ["bundledClientVersion", "compareServerVersion", "parseVersion", "versionWarning"]],
];

for (const [name, shim, source, names] of SHIMS) {
  test(`scripts/lib/${name}.mjs re-exports the TypeScript module's functions`, () => {
    assert.deepEqual(Object.keys(shim).sort(), [...names].sort());
    for (const key of names) assert.equal(Reflect.get(shim, key), Reflect.get(source, key), key);
  });
}

test("the runtime pack shims register the runtime job hook and report section", () => {
  assert.ok(listJobHooks().some((hook) => hook.id === "runtime"));
  assert.ok(listReportSections().some((section) => section.id === "background-jobs"));
});
