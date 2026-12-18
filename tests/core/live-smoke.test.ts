// Live smoke test of the Effect commands against the local OpenCode service.
// Skipped unless OPENCODE_LIVE_SMOKE_DIR names a throwaway folder, e.g.
//   OPENCODE_LIVE_SMOKE_DIR=D:/Development/Tools/ocwt/scratch/effect-core npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Schema } from "effect";
import { runCommand } from "../../plugins/opencode/scripts/lib/process.mjs";
import { entryPoint } from "../helpers.mjs";

const LIVE_DIR = process.env["OPENCODE_LIVE_SMOKE_DIR"];

const SetupJson = Schema.Struct({ installed: Schema.Boolean, serverRunning: Schema.Boolean, version: Schema.NullOr(Schema.String) });
const JobJson = Schema.Struct({ id: Schema.String, status: Schema.NullOr(Schema.String), elapsed: Schema.NullOr(Schema.String) });
const ListJson = Schema.Struct({ running: Schema.Array(JobJson), recent: Schema.Array(JobJson) });
const OneJson = Schema.Struct({ job: JobJson });

test("setup and status work against the live OpenCode service", { skip: !LIVE_DIR, timeout: 600_000 }, async () => {
  const workspace = path.join(LIVE_DIR ?? "", `run-${Date.now().toString(36)}`);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# smoke\n");
  assert.equal((await runCommand("git", ["init", "--quiet"], { cwd: workspace })).exitCode, 0);

  const env = { OPENCODE_COMPANION_DATA: `${workspace}-data`, OPENCODE_COMPANION_SESSION_ID: "effect-core-smoke" };
  const companion = async (...args: ReadonlyArray<string>) => {
    const result = await runCommand(process.execPath, [entryPoint("opencode-companion.mjs"), ...args], { cwd: workspace, env });
    assert.equal(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  const decode = <T>(schema: Schema.Codec<T, unknown>, text: string): T => Schema.decodeUnknownSync(schema)(JSON.parse(text));

  const setup = decode(SetupJson, await companion("setup", "--json"));
  assert.deepEqual([setup.installed, setup.serverRunning], [true, true]);

  const started = await companion("task", "--background", "--agent", "plan", "Reply with the single word OK. Do not use any tool.");
  const jobId = /background: (\S+)/.exec(started)?.[1];
  assert.ok(jobId, started);

  const listed = decode(ListJson, await companion("status", "--json"));
  assert.ok([...listed.running, ...listed.recent].some((job) => job.id === jobId), "status lists the new job");

  await companion("wait-and-result", jobId, "--max-wait", "300");
  const one = decode(OneJson, await companion("status", jobId.slice(0, 12), "--json"));
  assert.equal(one.job.id, jobId);
  assert.equal(one.job.status, "completed");
  assert.match(one.job.elapsed ?? "", /^\d+(ms|s|m \d+s)$/);
  assert.match(await companion("status"), new RegExp(`\\*\\*${jobId}\\*\\* \\(task\\) — completed`));
});
