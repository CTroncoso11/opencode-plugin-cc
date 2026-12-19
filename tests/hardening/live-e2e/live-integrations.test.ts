// Live E2E: the integration commands. GitHub is a local fake API (GITHUB_API_URL); OpenCode is the real server.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { expectCode, jobId, LIVE, LIVE_TIMEOUT_MS, MODEL, sandbox, type Sandbox } from "./live-support.ts";

const FLAGS = ["--model", MODEL];

interface Recorded {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly body: string;
}

/** Answers by path; a `METHOD path` key wins over the bare path. */
const ROUTES: Readonly<Record<string, unknown>> = {
  "/repos/acme/app": { default_branch: "main" },
  "/repos/acme/app/issues/4": { number: 4, title: "Add a hello file", body: "Create hello.txt containing exactly the word hello.", state: "open", html_url: "https://example/issues/4", labels: [{ name: "enhancement" }] },
  "/repos/acme/app/issues/4/comments": [],
  "/repos/acme/app/pulls": [],
  "POST /repos/acme/app/pulls": { number: 9, html_url: "https://example/pull/9" },
  "/repos/acme/app/actions/runs": { workflow_runs: [{ id: 77, name: "CI", conclusion: "failure", html_url: "https://example/runs/77", head_branch: "master", head_sha: "abc" }] },
  "/repos/acme/app/actions/runs/77/jobs": { jobs: [{ id: 5, name: "test", conclusion: "failure", html_url: "https://example/jobs/5" }] },
  "/repos/acme/app/check-runs/5/annotations": [{ path: "a.test.js", start_line: 2, end_line: 2, annotation_level: "failure", title: "Test failed", message: "expected 1, got 2" }],
};

async function fakeGitHub(t: { after: (callback: () => void) => void }): Promise<{ readonly env: NodeJS.ProcessEnv; readonly requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      requests.push({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString() });
      const url = (request.url ?? "").split("?")[0] ?? "";
      const route = ROUTES[`${request.method} ${url}`] ?? ROUTES[url];
      response.statusCode = route === undefined ? 404 : request.method === "POST" ? 201 : 200;
      response.end(JSON.stringify(route ?? { message: "Not Found" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { env: { GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, GH_TOKEN: "test-token" }, requests };
}

const withOrigin = (sb: Sandbox): void => {
  const bare = path.join(path.dirname(sb.repo), "origin.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["-C", sb.repo, "remote", "add", "origin", bare]);
};

describe("live E2E: scheduled tasks", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS }, () => {
  it("prints the install recipe and writes a launcher that starts an isolated tagged job", async (t) => {
    const sb = await sandbox(t, "schedule");
    assert.match(expectCode(await sb.run(["schedule", "list"]), 0), /deps-update[\s\S]*flaky-hunt/);
    const json = JSON.parse(expectCode(await sb.run(["schedule", "flaky-hunt", "--scheduler", "cron", "--json", ...FLAGS]), 0)) as { launcher: string; promptFile: string; install: string[] };
    assert.ok(fs.existsSync(json.promptFile));
    assert.match(json.install.join("\n"), /^0 3 \* \* 1 sh /m);
    fs.writeFileSync(json.promptFile, "Create a file named scheduled.txt containing exactly the word scheduled. Reply with the word done.\n");
    execFileSync("sh", [json.launcher], { env: { ...process.env, OPENCODE_COMPANION_DATA: path.join(path.dirname(sb.repo), "data") } });
    const status = expectCode(await sb.run(["status", "@flaky-hunt", "--json"]), 0);
    const { job } = JSON.parse(status) as { job: { id: string; name: string | null; tags: string[] } | null };
    assert.equal(job?.name, "flaky-hunt");
    assert.deepEqual(job?.tags, ["scheduled"]);
    expectCode(await sb.run(["wait-and-result", job?.id ?? "", "--max-wait", "300"]), 0);
  });
});

describe("live E2E: issue and CI integrations", { skip: !LIVE, timeout: LIVE_TIMEOUT_MS * 3 }, () => {
  it("solves an issue in a worktree, returns the typed result and opens a pull request", async (t) => {
    const sb = await sandbox(t, "issue");
    withOrigin(sb);
    const github = await fakeGitHub(t);
    const prompt = path.join(sb.dataDir, "issue-4.md");
    const context = JSON.parse(expectCode(await sb.run(["issue", "4", "--repo", "acme/app", "--json", "--out", prompt], { env: github.env }), 0)) as { title: string };
    assert.equal(context.title, "Add a hello file");
    const started = expectCode(await sb.run(["task", "--background", "--isolate", ...FLAGS, "--title", "Issue #4", "--prompt-file", prompt]), 0);
    const id = jobId(started);
    expectCode(await sb.run(["wait-and-result", id, "--max-wait", "300"]), 0);
    const result = JSON.parse(expectCode(await sb.run(["agent-result", id]), 0)) as { ok: boolean; files: string[]; worktree: { branch: string; state: string } | null };
    assert.equal(result.ok, true);
    assert.equal(result.worktree?.state, "pending");
    assert.ok(result.files.length > 0);
    const dry = expectCode(await sb.run(["open-pr", id, "--issue", "4", "--repo", "acme/app", "--dry-run"], { env: github.env }), 0);
    assert.match(dry, /Dry run/);
    const opened = JSON.parse(expectCode(await sb.run(["open-pr", id, "--issue", "4", "--repo", "acme/app", "--json"], { env: github.env }), 0)) as { url: string };
    assert.equal(opened.url, "https://example/pull/9");
    const post = github.requests.find((request) => request.method === "POST");
    assert.match(post?.body ?? "", /Closes #4/);
    assert.match(execFileSync("git", ["-C", sb.repo, "branch", "-a", "--list", "opencode/*"], { encoding: "utf8" }), /opencode\//);
    expectCode(await sb.run(["discard", id]), 0);
  });

  it("reads the annotations of a failed run and refuses a run that has none", async (t) => {
    const sb = await sandbox(t, "fix-ci");
    const github = await fakeGitHub(t);
    const context = JSON.parse(expectCode(await sb.run(["fix-ci", "--repo", "acme/app", "--json", "--branch", "master"], { env: github.env }), 0)) as { failedJobs: Array<{ name: string; annotations: number }>; prompt: string };
    assert.deepEqual(context.failedJobs, [{ name: "test", url: "https://example/jobs/5", annotations: 1 }]);
    assert.match(context.prompt, /a\.test\.js:2 \[failure\] Test failed: expected 1, got 2/);
    assert.equal((await sb.run(["fix-ci", "--repo", "acme/app", "--run", "78"], { env: github.env })).code, 4);
  });
});
