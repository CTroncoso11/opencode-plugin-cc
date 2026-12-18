import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";

/** A git repository with one commit, removed after the test; its real path. */
export async function gitRepo(t: TestContext): Promise<string> {
  const dir = createTmpDir("opencode-flows-next");
  t.after(() => cleanupTmpDir(dir));
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) {
    await runCommand("git", args, { cwd: dir });
  }
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  await runCommand("git", ["add", "."], { cwd: dir });
  await runCommand("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return fs.realpathSync(dir);
}

export const worktreeCount = async (repo: string): Promise<number> =>
  (await runCommand("git", ["worktree", "list"], { cwd: repo })).stdout.trim().split("\n").length;

/** The fixture agent: `write <file>=<text>` lines of a prompt become files in the folder the client works in. */
export function writeFiles(text: string, directory: string | undefined, accept: (file: string) => boolean = () => true): void {
  if (!directory) return;
  for (const match of text.matchAll(/^write (\S+?)=(\S*)$/gm)) {
    const [, file = "", content = ""] = match;
    if (accept(file)) fs.writeFileSync(path.join(directory, file), `${content}\n`);
  }
}
