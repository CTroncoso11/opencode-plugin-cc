import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { prune } from "../../plugins/opencode/src/core/commands/prune.ts";
import { exitCodeOf } from "../../plugins/opencode/src/core/errors.ts";
import { CONFIG_DEFAULTS } from "../../plugins/opencode/src/core/domain/config.ts";
import { job, makeWorld, run, WORKSPACE } from "./fakes.ts";

const OTHER = "/work/other";

for (const argv of [["--days", "-1"], ["--max-jobs", "x"], ["--days", "1.5"]]) {
  test(`prune ${argv.join(" ")} is a usage error`, async () => {
    const { layer, recorder } = makeWorld();
    const out = await run(Effect.exit(prune(argv)), layer);
    const failure = Exit.findErrorOption(out.value);
    assert.equal(failure._tag === "Some" ? exitCodeOf(failure.value) : undefined, 3);
    assert.match(failure._tag === "Some" ? failure.value.message : "", /needs a whole number of 0 or more \(0 means no limit\)/);
    assert.deepEqual(recorder.pruned, []);
  });
}

test("prune applies the workspace's retention with the flags over it, then sweeps its snapshots", async () => {
  const { layer, recorder } = makeWorld({
    settings: { [WORKSPACE]: { retention: { days: 7, maxJobs: 5 } } },
    prune: (workspace, request) => ({ workspace, removedJobs: ["task-old"], removedFiles: 3, freedBytes: 2_560, keptJobs: 2, dryRun: request.dryRun }),
  });
  const out = await run(prune(["--max-jobs", "2"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.pruned, [{ workspace: WORKSPACE, request: { days: 7, maxJobs: 2, dryRun: false } }]);
  assert.deepEqual(recorder.swept, [WORKSPACE]);
  assert.deepEqual(out.stdout, [`Removed 1 job(s) and 3 file(s) (2.5 KB) in ${WORKSPACE}; 2 job(s) kept.`]);
});

test("prune --all --dry-run reports every workspace with state as JSON and sweeps nothing", async () => {
  const { layer, recorder } = makeWorld({
    states: { [WORKSPACE]: { jobs: [job({ id: "task-a" })] }, [OTHER]: { jobs: [] } },
    settings: { [OTHER]: { retention: { ...CONFIG_DEFAULTS.retention, days: 3 } } },
  });
  const out = await run(prune(["--all", "--dry-run", "--json", "--days", "0"]), layer);
  assert.deepEqual(recorder.pruned.map((entry) => entry.workspace), [WORKSPACE, OTHER]);
  assert.deepEqual(recorder.pruned.map((entry) => entry.request.days), [0, 0]);
  assert.deepEqual(recorder.swept, []);
  assert.deepEqual(JSON.parse(out.stdout.join("\n")), {
    dryRun: true,
    workspaces: [
      { workspace: WORKSPACE, removedJobs: [], removedFiles: 0, freedBytes: 0, keptJobs: 1, dryRun: true },
      { workspace: OTHER, removedJobs: [], removedFiles: 0, freedBytes: 0, keptJobs: 0, dryRun: true },
    ],
  });
});

test("prune --all without any workspace state says so", async () => {
  const { layer } = makeWorld();
  const out = await run(prune(["--all"]), layer);
  assert.deepEqual(out.stdout, ["No workspace state to prune."]);
});

test("prune describes a dry run and small sizes", async () => {
  const { layer } = makeWorld({ prune: (workspace) => ({ workspace, removedJobs: [], removedFiles: 1, freedBytes: 12, keptJobs: 0, dryRun: true }) });
  const out = await run(prune(["--dry-run"]), layer);
  assert.deepEqual(out.stdout, [`Would remove 0 job(s) and 1 file(s) (12 B) in ${WORKSPACE}; 0 job(s) kept.`]);
});
