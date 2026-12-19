import "./hardening/flows/server-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { type CommandResult } from "../plugins/opencode/src/lib/process.ts";
import { runCommand } from "./promise-api/process.ts";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { serveFake, useRepo, writingAgent } from "./hardening/flows/helpers.ts";
import type { V2Options } from "./v2-fixture.mjs";

const PLUGIN = path.resolve("plugins/opencode");
const SKILL = path.join(PLUGIN, "skills", "opencode-code-mode", "SKILL.md");
const posix = (file: string): string => file.replace(/\\/g, "/");

/** The ```js examples of the code mode skill, in order. */
function skillExamples(): string[] {
  return [...fs.readFileSync(SKILL, "utf8").matchAll(/^```js\r?\n([\s\S]*?)^```/gm)].map((match) => match[1] ?? "");
}

/** Copy a folder without fs.cpSync, which fails on non-ASCII Windows paths in Node 22. */
function copyTree(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else fs.copyFileSync(source, target);
  }
}

/** The plugin as a release ships it: the manifest, the launcher and dist/, no sources and no node_modules. */
function releaseCopy(t: TestContext): string {
  const dist = path.join(PLUGIN, "dist");
  if (!fs.existsSync(path.join(dist, "script-runner.mjs"))) throw new Error(`${dist} is not built. Run "npm run build" first.`);
  const root = path.join(createTmpDir("opencode-code-mode-release"), "opencode");
  t.after(() => cleanupTmpDir(path.dirname(root)));
  copyTree(path.join(PLUGIN, ".claude-plugin"), path.join(root, ".claude-plugin"));
  copyTree(dist, path.join(root, "dist"));
  fs.mkdirSync(path.join(root, "scripts"));
  fs.copyFileSync(path.join(PLUGIN, "scripts", "run.sh"), path.join(root, "scripts", "run.sh"));
  return root;
}

interface Runner {
  readonly repo: string;
  readonly run: (code: string, args?: ReadonlyArray<string>, options?: { readonly name?: string; readonly env?: Readonly<Record<string, string>> }) => Promise<CommandResult>;
}

/** A repository served by a fake OpenCode, and a way to run a script with the launcher of the plugin at `root`. */
async function scripts(t: TestContext, root: string, env: Readonly<Record<string, string>>, server: V2Options = {}): Promise<Runner> {
  const repo = await useRepo(t);
  await serveFake(t, { onPrompt: writingAgent, ...server });
  const folder = createTmpDir("opencode-code-mode-script");
  t.after(() => cleanupTmpDir(folder));
  return {
    repo,
    run: (code, args = [], { name = "script.mjs", env: extra = {} } = {}) => {
      const file = path.join(folder, name);
      fs.writeFileSync(file, code);
      return runCommand("sh", [posix(path.join(root, "scripts", "run.sh")), "script", posix(file), ...args], { cwd: repo, env: { ...env, ...extra } });
    },
  };
}

const FROM_DIST = { OPENCODE_COMPANION_FROM_SOURCE: "0" };
const FROM_SOURCE = { OPENCODE_COMPANION_FROM_SOURCE: "1" };

const lines = (result: CommandResult): string[] => result.stdout.trim().split(/\r?\n/);

describe("the code mode skill", () => {
  it("names itself, says when to use it, and has three examples", () => {
    const text = fs.readFileSync(SKILL, "utf8");
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    assert.match(front, /^name: opencode-code-mode$/m);
    assert.match(front, /^description: .*multi-job.*Not for a single task/m);
    assert.match(text, /sh "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/run\.sh" script <file\.mjs>/);
    assert.equal(skillExamples().length, 3);
  });
});

describe("run.sh script", () => {
  it("runs the skill's examples from a release copy (dist only)", async (t) => {
    const { repo, run } = await scripts(t, releaseCopy(t), FROM_DIST);
    const [parallel = "", bestOf = "", report = ""] = skillExamples();

    const both = await run(parallel, ["write p1.txt=1", "write p2.txt=2"]);
    assert.equal(both.exitCode, 0, both.stderr);
    assert.equal(lines(both).length, 2);
    for (const line of lines(both)) assert.match(line, /^task-\S+ completed \$0\.0000: Final V2 output$/);

    const picked = await run(bestOf, ["write best.txt=x", "vendor/requested", "env/model", "git --version"]);
    assert.equal(picked.exitCode, 0, picked.stderr);
    assert.equal(picked.stdout.trim(), "picked 1 (vendor/requested): best.txt");
    assert.equal(fs.readFileSync(path.join(repo, "best.txt"), "utf8"), "x\n");

    const spend = await run(report);
    assert.equal(spend.exitCode, 0, spend.stderr);
    assert.match(spend.stdout, /^task-\S+ completed \$0\.0000 /m);
    assert.match(lines(spend).at(-1) ?? "", /^today: \$0\.0000 in 5 job\(s\); daily budget none$/);
  });

  it("runs an example from source, passes the script's arguments, and exits with the code of an API failure", async (t) => {
    const { run } = await scripts(t, PLUGIN, FROM_SOURCE);
    const [parallel = ""] = skillExamples();
    const one = await run(parallel, ["write s.txt=1"]);
    assert.equal(one.exitCode, 0, one.stderr);
    assert.match(one.stdout, /^task-\S+ completed /);

    const failing = await run(`const oc = await import(process.env.OPENCODE_API);\nconsole.log(process.argv.slice(2).join("|"));\nawait oc.status("task-none");\n`, ["a b", "c"]);
    assert.equal(failing.exitCode, 4);
    assert.equal(failing.stdout.trim(), "a b|c");
    assert.match(failing.stderr, /^opencode script: .*task-none.* \(not_found\)$/m);
  });

  it("waits for API calls the script did not await, and exits with the code of a rejection it did not handle", async (t) => {
    let busy = true;
    const { run } = await scripts(t, PLUGIN, FROM_DIST, { active: () => busy });
    const release = setTimeout(() => {
      busy = false;
    }, 2500);
    t.after(() => clearTimeout(release));
    const pending = await run([
      "const oc = await import(process.env.OPENCODE_API);",
      "oc.run(\"write late.txt=1\", { maxWait: 60 }).then((r) => oc.status(r.id)).then((s) => console.log(`${s.status} ${s.files.join(\",\")}`));",
    ].join("\n"));
    assert.equal(pending.exitCode, 0, pending.stderr);
    assert.equal(pending.stdout.trim(), "completed late.txt");

    const unhandled = await run("const oc = await import(process.env.OPENCODE_API);\noc.status(\"task-none\").then(() => console.log(\"found\"));\n");
    assert.equal(unhandled.exitCode, 4, unhandled.stderr);
    assert.match(unhandled.stderr, /^opencode script: .*task-none.* \(not_found\)$/m);
  });

  it("runs a TypeScript script with Node from the bundle", async (t) => {
    const { run } = await scripts(t, PLUGIN, FROM_DIST);
    const code = [
      "const oc: { list: (options: object) => Promise<ReadonlyArray<{ id: string }>> } = await import(process.env[\"OPENCODE_API\"] ?? \"\");",
      "const jobs: ReadonlyArray<{ id: string }> = await oc.list({});",
      "console.log(`jobs: ${jobs.length}`);",
    ].join("\n");
    const result = await run(code, [], { name: "report.ts", env: { OPENCODE_COMPANION_RUNTIME: "node" } });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), "jobs: 0");
  });

  it("explains how to call it without a script", async () => {
    const result = await runCommand("sh", [posix(path.join(PLUGIN, "scripts", "run.sh")), "script"], { env: FROM_DIST });
    assert.equal(result.exitCode, 3);
    assert.match(result.stderr, /usage: run\.sh script <file\.mjs\|file\.ts>/);
  });
});
