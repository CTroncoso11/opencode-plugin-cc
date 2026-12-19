import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { useDataDir } from "../support.ts";
import { auditLogPath, readAudit } from "../../plugins/opencode/src/lib/audit.ts";
import { findJob } from "../../plugins/opencode/src/lib/job-control.ts";
import { stateFilePath } from "../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../plugins/opencode/src/lib/tracked-jobs.ts";

const TRACKED = pathToFileURL(path.resolve("plugins/opencode/src/lib/tracked-jobs.ts")).href;

async function until(what: string, condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 400 && !condition(); tries++) await sleep(25);
  assert.ok(condition(), `timed out waiting for ${what}`);
}

test("a failed job is not seen failed before its audit line exists: the status and the line are one state update", async (t) => {
  useDataDir(t, createTmpDir("opencode-audit-order"));
  const workspace = createTmpDir("opencode-audit-order-ws");
  t.after(() => cleanupTmpDir(workspace));
  const job = createJobRecord(workspace, "task", { request: {} });

  // Hold the audit lock, so the worker stops inside its state update, right where it writes the line.
  const auditLock = `${auditLogPath(workspace)}.lock`;
  fs.mkdirSync(path.dirname(auditLock), { recursive: true });
  fs.writeFileSync(auditLock, String(process.pid), { flag: "wx" });

  const script = `import { failTrackedJob, jobLog } from ${JSON.stringify(TRACKED)};
failTrackedJob(${JSON.stringify(workspace)}, ${JSON.stringify(job.id)}, new Error("boom"), jobLog(${JSON.stringify(workspace)}, ${JSON.stringify(job.id)}));`;
  const worker = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], {
    env: process.env, stdio: "ignore", windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve) => worker.once("close", resolve));
  t.after(() => worker.kill());

  await until("the worker to enter its state update", () => fs.existsSync(`${stateFilePath(workspace)}.lock`));
  await sleep(300);
  assert.notEqual(findJob(workspace, job.id)?.status, "failed", "the final status is not visible before the audit line");
  assert.deepEqual(readAudit({ workspace }), []);

  fs.rmSync(auditLock);
  assert.equal(await closed, 0);
  assert.equal(findJob(workspace, job.id)?.status, "failed");
  assert.deepEqual(readAudit({ workspace }).map((entry) => [entry["jobId"], entry["outcome"]]), [[job.id, "failed"]]);
});
