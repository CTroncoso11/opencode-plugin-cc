import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { loadState, type JobData } from "../../../plugins/opencode/src/lib/state.ts";
import { isProcessAlive, killProcessTree } from "../../../plugins/opencode/src/lib/process.ts";
import { runCommand } from "../../promise-api/process.ts";
import { serveV2 } from "../../v2-fixture.mjs";
import { records } from "../../support.ts";
import { companion, eventually, hasBundle, parseObject, SH, stringOf, targets, trickyDir, type CompanionTarget } from "./helpers.ts";

const skip = !SH && "sh is not on PATH";

async function gitRepo(t: TestContext): Promise<string> {
  const dir = fs.realpathSync(trickyDir(t, "repo"));
  for (const args of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "T"], ["config", "core.autocrlf", "false"]]) await runCommand("git", args, { cwd: dir });
  fs.writeFileSync(path.join(dir, "README ü.md"), "# repo\n");
  await runCommand("git", ["add", "."], { cwd: dir });
  await runCommand("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

const normalize = (text: string, ...values: ReadonlyArray<string>): string =>
  values.reduce((out, value) => out.replaceAll(value, "<dir>").replaceAll(value.replaceAll("\\", "\\\\"), "<dir>"), text)
    .replace(/\b(task|review)-[0-9a-z]+-[0-9a-f]{8}\b/g, "$1-<id>")
    .replace(/\d+(\.\d+)?\s?(ms|s|m)\b/g, "<time>");

describe("the companion across runtimes and builds", { skip, concurrency: 4 }, () => {
  const all = targets();

  it("covers the bundle when it is built", () => {
    assert.equal(hasBundle(), true, "run `npm run build` first: the tests compare the bundle with the sources");
  });

  const failures: ReadonlyArray<readonly [ReadonlyArray<string>, number]> = [
    [["result", "nope"], EXIT.NOT_FOUND],
    [["cancel", "nope"], EXIT.NOT_FOUND],
    [["wait-and-result", "nope", "--max-wait", "1"], EXIT.NOT_FOUND],
    [["bogus"], EXIT.USAGE],
    [["task"], EXIT.USAGE],
    [["status", "--json"], EXIT.OK],
  ];

  it("returns the same output and exit codes for every runtime and build, from a workspace with spaces and unicode", async (t) => {
    const workspace = trickyDir(t, "ws");
    const outputs = new Map<string, string>();
    await Promise.all(all.map(async (target) => {
      const dataDir = trickyDir(t, "data");
      const results = [];
      for (const [args, code] of failures) {
        const result = await companion({ ...target, dataDir, baseUrl: "http://127.0.0.1:1" }, workspace, [...args, "--cwd", workspace]);
        assert.equal(result.exitCode, code, `${target.runtime}/${target.mode} ${args.join(" ")}: ${result.stderr}`);
        results.push(`${result.exitCode}|${normalize(result.stdout, workspace, fs.realpathSync(workspace))}|${normalize(result.stderr, workspace, fs.realpathSync(workspace))}`);
      }
      outputs.set(`${target.runtime}/${target.mode}`, results.join("\n"));
    }));
    assert.equal(new Set(outputs.values()).size, 1, JSON.stringify([...outputs], null, 2));
  });

  for (const target of all) {
    it(`runs a task in a git repository with spaces and unicode (${target.runtime}, ${target.mode})`, async (t) => {
      const { baseUrl } = await serveV2(t);
      const repo = await gitRepo(t);
      const dataDir = trickyDir(t, "data");
      const run = (args: ReadonlyArray<string>) => companion({ ...target, dataDir, baseUrl }, repo, args);
      const done = await run(["task", "--cwd", repo, "Reply with the final output"]);
      assert.equal(done.exitCode, 0, done.stderr);
      assert.match(done.stdout, /Final V2 output/);
      const status = parseObject((await run(["status", "--json", "--cwd", repo])).stdout);
      assert.equal(stringOf(status["workspaceRoot"]), fs.realpathSync.native(repo));
      assert.deepEqual(records(status["recent"]).map((job) => job["status"]), ["completed"]);
    });
  }

  it("runs the Stop hook from the bundle and from the source, with stdin and a unicode workspace", async (t) => {
    const { baseUrl } = await serveV2(t);
    const workspace = trickyDir(t, "ws");
    const outputs = new Set<string>();
    for (const target of all) {
      const dataDir = trickyDir(t, "data");
      const hook = await companion({ ...target, dataDir, baseUrl }, workspace, ["stop-review-gate-hook.mjs"], {}, JSON.stringify({ cwd: workspace, session_id: "s-1" }));
      assert.equal(hook.exitCode, 0, hook.stderr);
      outputs.add(`${hook.stdout}|${hook.stderr}`);
    }
    assert.equal(outputs.size, 1, [...outputs].join("\n"));
  });
});

describe("kill and crash recovery", { skip }, () => {
  const jobsOf = (workspace: string): JobData[] => loadState(workspace).jobs ?? [];

  for (const target of targets()) {
    it(`reports a job whose worker was killed as failed, and leaves no lock behind (${target.runtime}, ${target.mode})`, async (t) => {
      const { baseUrl } = await serveV2(t, { stall: true });
      const repo = await gitRepo(t);
      const dataDir = trickyDir(t, "data");
      const withData: CompanionTarget = { ...target, dataDir, baseUrl };
      process.env["OPENCODE_COMPANION_DATA"] = dataDir;
      t.after(() => {
        delete process.env["OPENCODE_COMPANION_DATA"];
      });

      const started = await companion(withData, repo, ["task", "--background", "--cwd", repo, "Reply with the final output"]);
      assert.equal(started.exitCode, 0, started.stderr);
      const id = /background: (\S+)/.exec(started.stdout)?.[1] ?? "";
      assert.ok(id, started.stdout);

      let pid = 0;
      await eventually(() => {
        const pidValue = jobsOf(repo).find((job) => job.id === id)?.["pid"];
        pid = typeof pidValue === "number" ? pidValue : 0;
        return pid > 0 && isProcessAlive(pid);
      }, 20_000);
      killProcessTree(pid, "SIGKILL");
      await eventually(() => !isProcessAlive(pid));

      const waited = await companion(withData, repo, ["wait-and-result", id, "--max-wait", "30", "--cwd", repo]);
      assert.equal(waited.exitCode, EXIT.FAILED, waited.stdout + waited.stderr);
      assert.match(waited.stdout + waited.stderr, /worker exited|failed/i);
      assert.equal(jobsOf(repo).find((job) => job.id === id)?.["status"], "failed");

      const locks = fs.readdirSync(path.join(dataDir, "state"), { recursive: true }).map(String).filter((name) => name.endsWith(".lock"));
      assert.deepEqual(locks, []);
      const status = await companion(withData, repo, ["status", "--json", "--cwd", repo]);
      assert.equal(status.exitCode, 0, status.stderr);
    });
  }
});
