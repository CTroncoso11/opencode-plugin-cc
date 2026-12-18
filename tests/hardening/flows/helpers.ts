// Shared fixtures of the flows hardening tests: workspaces, fake OpenCode
// server settings and job records.

import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir } from "../../helpers.mjs";
import { useDataDir } from "../../support.ts";
import { serveV2, type V2Fixture, type V2Options } from "../../v2-fixture.mjs";
import type { ParallelEntry } from "../../../plugins/opencode/src/lib/parallel.ts";
import { upsertJob } from "../../../plugins/opencode/src/lib/state.ts";
import { createJobRecord } from "../../../plugins/opencode/src/lib/tracked-jobs.ts";

/** A workspace folder and a companion data folder, both removed after the test. */
export function useWorkspace(t: TestContext, prefix = "opencode-hard-flows"): string {
  useDataDir(t, createTmpDir(`${prefix}-data`));
  const workspace = createTmpDir(`${prefix}-ws`);
  t.after(() => cleanupTmpDir(workspace));
  return fs.realpathSync(workspace);
}

/** A git repository with a commit, and a data folder. */
export async function useRepo(t: TestContext, files?: Record<string, string>): Promise<string> {
  useDataDir(t, createTmpDir("opencode-hard-flows-data"));
  return createGitRepo(t, files ? { files } : {});
}

const SERVER_ENV: Readonly<Record<string, string>> = {
  OPENCODE_SERVER_PASSWORD: "fixture",
  OPENCODE_SERVER_USERNAME: "opencode",
  OPENCODE_COMPLETION_POLL_MS: "10",
  OPENCODE_PROMPT_TIMEOUT_MS: "5000",
  OPENCODE_SETTLE_TIMEOUT_MS: "100",
  OPENCODE_COMPANION_SESSION_ID: "hard-flows",
};

/** Point this process (and the workers it starts) at a fake OpenCode server. */
export function useServerEnv(t: TestContext, baseUrl: string): void {
  const values: Readonly<Record<string, string>> = { ...SERVER_ENV, OPENCODE_SERVER_URL: baseUrl };
  const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** A fake server whose address this process uses. */
export async function serveFake(t: TestContext, options: V2Options = {}): Promise<V2Fixture> {
  const server = await serveV2(t, options);
  useServerEnv(t, server.baseUrl);
  return server;
}

/** The fake agent follows prompts such as "write a.txt=hello" in the folder the client works in. */
export function writingAgent(text: string, { directory }: { readonly directory: string | undefined }): void {
  const match = /^write (\S+?)=(.*)$/.exec(text);
  if (match?.[1] && directory) fs.writeFileSync(path.join(directory, match[1]), `${match[2] ?? ""}\n`);
}

const BLANK: ParallelEntry = {
  n: 0, jobId: "task-x", label: "x", title: "x", model: null, status: "pending", files: [], insertions: 0, deletions: 0,
  costUSD: null, tokens: null, durationMs: null, verify: null, overlaps: [], applied: null, conflicts: [], discarded: false,
  error: null, worktree: null,
};

export const entry = (fields: Partial<ParallelEntry>): ParallelEntry => ({ ...BLANK, ...fields });

/** Pending task job records. */
export const pendingJobs = (workspace: string, count: number): string[] =>
  Array.from({ length: count }, () => createJobRecord(workspace, "task", { status: "pending" }).id);

export const markJob = (workspace: string, id: string, status: string, extra: Readonly<Record<string, unknown>> = {}): void => {
  upsertJob(workspace, { id, status, ...extra });
};

/** Poll until `done` holds (default: up to 20 s); fails the test with `what` otherwise. */
export async function waitFor(what: string, done: () => boolean, timeoutMs = 20_000): Promise<void> {
  for (const start = Date.now(); !done(); await sleep(25)) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A completed child with a worktree folder on disk and its job record. */
export function child(t: TestContext, workspace: string, n: number, fields: Partial<ParallelEntry> = {}, status = "completed"): ParallelEntry {
  const job = createJobRecord(workspace, "task", { status });
  const folder = fs.mkdtempSync(path.join(path.dirname(workspace), `wt-${n}-`));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  upsertJob(workspace, { id: job.id, worktree: { path: folder, branch: `opencode/${job.id}`, base: "abc" } });
  return entry({
    n, jobId: job.id, label: `t${n}`, title: `t${n}`, status, files: ["a.txt"], worktree: { path: folder, branch: `opencode/${job.id}` }, ...fields,
  });
}

export const parentWith = (workspace: string, type: string, entries: ParallelEntry[], fields: Record<string, unknown> = {}) =>
  createJobRecord(workspace, type, { status: "completed", parallel: { kind: type, base: "abc", children: entries }, ...fields });

