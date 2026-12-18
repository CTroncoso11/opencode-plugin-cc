import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { cleanupTmpDir, createTmpDir, setupTestEnv } from "../../helpers.mjs";
import { runCommand } from "../../../plugins/opencode/src/lib/process.ts";

export interface RepoFixture {
  readonly repo: string;
  readonly git: (...args: string[]) => Promise<string>;
  readonly write: (dir: string, file: string, text: string | Buffer) => void;
  readonly read: (dir: string, file: string) => string;
}

export const write = (dir: string, file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

export const read = (dir: string, file: string): string => fs.readFileSync(path.join(dir, file), "utf8");

/** Point the companion data folder at a temporary directory for one test. */
export function useTempData(t: TestContext): string {
  const dataDir = createTmpDir("hard-safety-data");
  const saved = { plugin: process.env["CLAUDE_PLUGIN_DATA"], companion: process.env["OPENCODE_COMPANION_DATA"], session: process.env["OPENCODE_COMPANION_SESSION_ID"] };
  setupTestEnv(dataDir);
  delete process.env["OPENCODE_COMPANION_DATA"];
  t.after(() => {
    for (const [key, value] of [["CLAUDE_PLUGIN_DATA", saved.plugin], ["OPENCODE_COMPANION_DATA", saved.companion], ["OPENCODE_COMPANION_SESSION_ID", saved.session]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanupTmpDir(dataDir);
  });
  return dataDir;
}

/** A git repository with a commit of `files`, in a temporary directory; also sets a temporary data folder. */
export async function makeRepo(
  t: TestContext,
  files: Readonly<Record<string, string | Buffer>> = { "a.txt": "one\ntwo\nthree\n", "b.txt": "bee\n" },
  config: ReadonlyArray<readonly [string, string]> = [],
): Promise<RepoFixture> {
  useTempData(t);
  const repo = fs.realpathSync(createTmpDir("hard-safety-repo"));
  t.after(() => cleanupTmpDir(repo));
  const git = async (...args: string[]): Promise<string> => {
    const result = await runCommand("git", args, { cwd: repo });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"], ...config.map(([k, v]) => ["config", k, v])]) {
    await git(...args);
  }
  for (const [file, text] of Object.entries(files)) write(repo, file, text);
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
  return { repo, git, write, read };
}
