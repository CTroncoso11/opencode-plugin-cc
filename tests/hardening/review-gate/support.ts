// Shared helpers for the review-gate hardening tests.

import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir } from "../../helpers.mjs";
import { useDataDir } from "../../support.ts";
import { type CommandResult, type Env } from "../../../plugins/opencode/src/lib/process.ts";
import { runCommand } from "../../promise-api/process.ts";
import type { ListedModel, ModelLister } from "../../../plugins/opencode/src/lib/opencode-server.ts";
import type { ReviewClient } from "../../promise-api/reviews.ts";

export const SRC = path.resolve("plugins/opencode/src");

export const NODE_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"] as const;

/** A repository with one commit of `app.js`. */
export const gitRepo = (t: TestContext, branch = "main"): Promise<string> =>
  createGitRepo(t, { branch, files: { "app.js": "export const one = 1;\n" } });

/** A fresh companion data directory for one test. */
export function withDataDir(t: TestContext): string {
  const dir = createTmpDir("opencode-hard-data");
  useDataDir(t, dir);
  return dir;
}

/** A plain folder that is not a git repository. */
export function plainDir(t: TestContext): string {
  const dir = createTmpDir("opencode-hard-plain");
  t.after(() => cleanupTmpDir(dir));
  return dir;
}

export const git = (cwd: string, ...args: string[]): Promise<CommandResult> => runCommand("git", args, { cwd });

export async function commitFile(repo: string, name: string, content: string): Promise<void> {
  fs.writeFileSync(path.join(repo, name), content);
  await git(repo, "add", name);
  await git(repo, "commit", "-q", "-m", name);
}

export interface FakeReviewClient extends ReviewClient {
  readonly calls: { status: number; base: number };
}

export function reviewClient(
  { status = [], base = null }: { readonly status?: ReadonlyArray<object>; readonly base?: { readonly name?: string } | Error | null } = {},
): FakeReviewClient {
  const calls = { status: 0, base: 0 };
  return {
    calls,
    vcsStatus: () => {
      calls.status++;
      return Promise.resolve(status);
    },
    vcsBase: () => {
      calls.base++;
      return base instanceof Error ? Promise.reject(base) : Promise.resolve(base);
    },
  };
}

/** A model lister that answers with `models`, or fails with `error`. */
export const modelLister = (models: ReadonlyArray<ListedModel>, error?: Error): ModelLister<ListedModel> => ({
  listModels: () => (error ? Promise.reject(error) : Promise.resolve(models)),
});

export const model = (providerID: string, id: string): ListedModel => ({ providerID, id });

/** Run a TypeScript entry point of the plugin from source, as a fresh process. */
export function runSource(
  script: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly input?: string; readonly env?: Env },
): Promise<CommandResult> {
  return runCommand(process.execPath, [...NODE_FLAGS, path.join(SRC, script), ...args], {
    cwd: options.cwd, input: options.input, env: { ...process.env, ...options.env },
  });
}
