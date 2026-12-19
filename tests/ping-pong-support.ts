// Plays Claude's part of the ping-pong loop with the commands the skill documents, so the skill and the companion cannot drift apart.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";

const PLUGIN_ROOT = path.resolve("plugins/opencode").replaceAll("\\", "/");
const SKILL = fs.readFileSync(path.join(PLUGIN_ROOT, "skills/opencode-ping-pong/SKILL.md"), "utf8");
const COMMANDS = [...SKILL.matchAll(/^sh .+$/gm), ...SKILL.matchAll(/`((?:sh|git) [^`]+)`/g)].map((match) => match[1] ?? match[0]);

type Values = Readonly<Record<string, string>>;

/** The one documented command that contains `part`, with its <placeholders> filled in. */
function skillCommand(part: string, values: Values): string {
  const found = COMMANDS.filter((command) => command.includes(part));
  assert.equal(found.length, 1, `the skill has one command with "${part}"`);
  return (found[0] ?? "").replace(/<([a-z0-9-]+)>/g, (placeholder, name: string) => {
    const value = values[name];
    assert.ok(value !== undefined, `the test knows ${placeholder}`);
    return value;
  });
}

export interface PingPongInput {
  readonly repo: string;
  readonly scratchpad: string;
  readonly env: NodeJS.ProcessEnv;
  readonly plan: string;
  readonly verify: string;
  readonly rounds: number;
  readonly model?: string;
  /** Claude's review of the build in the worktree: the blocking findings. */
  readonly review: (worktree: string, diff: string) => ReadonlyArray<string>;
}

export interface PingPongResult {
  readonly passed: boolean;
  readonly jobs: ReadonlyArray<string>;
  readonly findings: ReadonlyArray<string>;
  readonly worktree: string;
  readonly finish: (action: "apply" | "discard") => Promise<void>;
}

/** Plan, then build, verify and review until a round passes, the same findings come back, or the rounds run out. */
export async function pingPong(input: PingPongInput): Promise<PingPongResult> {
  const env = { ...input.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT };
  const base = { repo: input.repo.replaceAll("\\", "/"), scratchpad: input.scratchpad.replaceAll("\\", "/"), cmd: input.verify };
  const sh = (command: string) => runCommand("sh", ["-c", command], { cwd: input.repo, env });
  const ok = async (command: string): Promise<string> => {
    const result = await sh(command);
    assert.equal(result.exitCode, 0, `${command}\n${result.stdout}${result.stderr}`);
    return result.stdout.trim();
  };
  const build = async (command: string): Promise<string> => {
    const started = await ok(input.model ? command.replace(" task ", ` task --model ${input.model} `) : command);
    const id = /\btask-[a-z0-9]+-[a-f0-9]{8}\b/.exec(started)?.[0];
    assert.ok(id, started);
    return id;
  };

  const jobs: string[] = [];
  let findings: ReadonlyArray<string> = [];
  let worktree = "";
  let passed = false;
  fs.writeFileSync(path.join(input.scratchpad, "pp-plan.md"), `${input.plan}\nDo not commit. Leave the changes uncommitted in the working tree.\n`);

  for (let round = 1; round <= input.rounds && !passed; round++) {
    const previous = jobs.at(-1);
    const job = await build(previous === undefined
      ? skillCommand("--isolate", base)
      : skillCommand("--resume-job", { ...base, n: String(round), "job-id": previous }));
    jobs.push(job);
    const values = { ...base, "round-1-job-id": jobs[0] ?? "", "job-id": job };

    const wait = `${skillCommand("/scripts/run.sh\" discard", values).replace(" discard ", " wait-and-result ")} --max-wait 570`;
    const built = await sh(wait);
    assert.ok(built.exitCode === 0 || built.exitCode === 1, `${wait}\n${built.stdout}${built.stderr}`);

    const entries = (await ok(skillCommand("worktree list", values))).split(/\r?\n\r?\n/);
    const entry = entries.find((text) => text.includes(`branch refs/heads/opencode/${jobs[0]}`));
    worktree = /^worktree (.+)$/m.exec(entry ?? "")?.[1]?.trim() ?? "";
    assert.ok(worktree, "the build worktree is listed");
    const commit = await ok(skillCommand("merge-base", values));
    const inWorktree = { ...values, worktree, base: commit };
    const diff = `${await ok(skillCommand('"<worktree>" status', inWorktree))}\n${await ok(skillCommand("diff <base>", inWorktree))}`;
    const verified = await sh(`cd "${worktree}" && ${input.verify}`);

    const reviewed = [...(verified.exitCode === 0 ? [] : [`verify failed: ${input.verify}`]), ...input.review(worktree, diff)];
    passed = built.exitCode === 0 && reviewed.length === 0;
    const repeated = reviewed.some((finding) => findings.includes(finding));
    findings = reviewed;
    if (repeated) break;
    if (!passed) fs.writeFileSync(path.join(input.scratchpad, `pp-fix-${round + 1}.md`), `${reviewed.join("\n")}\n`);
  }

  const finish = async (action: "apply" | "discard"): Promise<void> => {
    await ok(skillCommand(`/scripts/run.sh" ${action}`, { ...base, "job-id": jobs.at(-1) ?? "" }));
  };
  return { passed, jobs, findings, worktree, finish };
}
