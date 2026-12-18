// Live smoke test of code mode against the local OpenCode service: a script
// runs two tiny tasks in parallel and prints one line each. Skipped unless
// OPENCODE_LIVE_SMOKE_DIR names a throwaway folder, e.g.
//   OPENCODE_LIVE_SMOKE_DIR=D:/Development/Tools/ocwt/scratch/code-mode npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runCommand } from "../../plugins/opencode/src/lib/process.ts";

const LIVE_DIR = process.env["OPENCODE_LIVE_SMOKE_DIR"];

const SCRIPT = `const oc = await import(process.env.OPENCODE_API);
const words = ["ALPHA", "BETA"];
const started = await Promise.all(words.map((word) => oc.task(\`Reply with the single word \${word}. Do not use any tool.\`, { agent: "plan" })));
const results = await Promise.all(started.map((job) => oc.wait(job.id, { maxWait: 300 })));
for (const r of results) console.log(\`\${r.status} \${r.model} $\${(r.costUSD ?? 0).toFixed(6)} \${r.summary.trim()}\`);
`;

test("a code mode script runs two tasks in parallel against the live OpenCode service", { skip: !LIVE_DIR, timeout: 600_000 }, async () => {
  const workspace = path.join(LIVE_DIR ?? "", `code-mode-${Date.now().toString(36)}`);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "README.md"), "# smoke\n");
  for (const args of [["init", "--quiet"], ["add", "."], ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init"]]) {
    assert.equal((await runCommand("git", args, { cwd: workspace })).exitCode, 0);
  }
  const script = path.join(workspace, "..", `${path.basename(workspace)}.mjs`);
  fs.writeFileSync(script, SCRIPT);

  const env = { OPENCODE_COMPANION_DATA: `${workspace}-data`, OPENCODE_COMPANION_SESSION_ID: "code-mode-smoke" };
  const launcher = path.resolve("plugins/opencode/scripts/run.sh").replace(/\\/g, "/");
  const result = await runCommand("sh", [launcher, "script", script.replace(/\\/g, "/")], { cwd: workspace, env });
  assert.equal(result.exitCode, 0, result.stderr);
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 2, result.stdout);
  assert.match(lines[0] ?? "", /^completed \S+ \$\d+\.\d{6} .*ALPHA/i);
  assert.match(lines[1] ?? "", /^completed \S+ \$\d+\.\d{6} .*BETA/i);
  console.log(result.stdout.trim());
});
