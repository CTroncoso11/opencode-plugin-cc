import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, test } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir } from "./helpers.mjs";
import { runCommand } from "../plugins/opencode/scripts/lib/process.mjs";
import { cli, serveV2 } from "./v2-fixture.mjs";
import { assertNoSecrets, scanSecrets } from "../plugins/opencode/scripts/lib/secret-scan.mjs";
import {
  editAllowed, editRulesFor, expandPathGlob, normalizePathGlob, protectedGlobs, replaceRules, wildcardMatch,
} from "../plugins/opencode/scripts/lib/path-rules.mjs";

const AWS_KEY = ["AKIA", "IOSFODNN7EXAMPLQ"].join("");
const GITHUB_TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;

describe("secret scan", () => {
  it("finds common credentials and masks them", () => {
    const text = [
      "Deploy with these settings:",
      `aws key ${AWS_KEY}`,
      `token ${GITHUB_TOKEN}`,
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "DATABASE_URL=postgres://admin:hunter2pass@db.internal:5432/app",
      "api_key = 'q8Zr2Lm4Xw9Tb7Nc'",
    ].join("\n");
    const findings = scanSecrets(text);
    assert.deepEqual(findings.map((f) => [f.kind, f.line]), [
      ["AWS access key", 2],
      ["GitHub token", 3],
      ["private key", 4],
      ["password in URL", 5],
      ["secret assignment", 6],
    ]);
    for (const finding of findings) assert.match(finding.preview, /^.{1,4}\*{3,8}$/);
    assert.ok(!JSON.stringify(findings).includes(AWS_KEY));
  });

  it("ignores ordinary text and placeholders", () => {
    const text = [
      "Fix the password reset flow so the token expires after 15 minutes.",
      "api_key: <your-api-key>",
      "API_KEY=${API_KEY}",
      "token = xxxxxxxxxxxxxxxxxxxx",
      "Read process.env.OPENAI_API_KEY in config.ts",
      "postgres://localhost:5432/app",
    ].join("\n");
    assert.deepEqual(scanSecrets(text), []);
  });

  it("blocks with a usage error unless allowed", () => {
    assert.throws(() => assertNoSecrets(`use ${AWS_KEY}`), (error) => {
      assert.equal(error.exitCode, 3);
      assert.match(error.message, /AWS access key on line 1/);
      assert.match(error.message, /--allow-secrets/);
      assert.ok(!error.message.includes(AWS_KEY));
      return true;
    });
    assert.doesNotThrow(() => assertNoSecrets(`use ${AWS_KEY}`, { allow: true }));
  });
});

describe("path rules", () => {
  it("matches like OpenCode wildcards", () => {
    assert.equal(wildcardMatch("src/*", "src/a/b.ts"), true);
    assert.equal(wildcardMatch("*.env", "a/b.env"), true);
    assert.equal(wildcardMatch("a?c", "abc"), true);
    assert.equal(wildcardMatch("src/*", "lib/src/a"), false);
    assert.equal(wildcardMatch("a.b", "aXb"), false);
  });

  it("normalizes and rejects path globs", () => {
    assert.equal(normalizePathGlob("./src\\lib/"), "src/lib/");
    assert.equal(normalizePathGlob(path.join("/repo", "src"), "/repo"), "src");
    assert.throws(() => normalizePathGlob("../other"), /must not contain/);
    assert.throws(() => normalizePathGlob("/etc/passwd"), /relative to the workspace/);
    assert.throws(() => normalizePathGlob(path.resolve("/elsewhere/x"), path.resolve("/repo")), /outside the workspace/);
    assert.throws(() => normalizePathGlob("  "), /empty/);
  });

  it("expands globs into wildcard resources", (t) => {
    const root = createTmpDir("rules");
    t.after(() => cleanupTmpDir(root));
    fs.mkdirSync(path.join(root, "docs"));
    assert.deepEqual(expandPathGlob("src/"), ["src/*", "*/src/*"]);
    assert.deepEqual(expandPathGlob("src/lib/"), ["src/lib/*"]);
    assert.deepEqual(expandPathGlob("docs", root), ["docs/*", "*/docs/*"]);
    assert.deepEqual(expandPathGlob("src/**/*.ts"), ["src/*.ts", "src/*/*.ts"]);
    assert.deepEqual(expandPathGlob("**/db/migrate/"), ["db/migrate/*", "*/db/migrate/*"]);
    assert.deepEqual(expandPathGlob("src/**"), ["src/*"]);
    assert.deepEqual(expandPathGlob(".env"), [".env", "*/.env"]);
    assert.deepEqual(expandPathGlob("*.lock"), ["*.lock"]);
    assert.deepEqual(expandPathGlob("**"), ["*"]);
  });

  it("protects defaults, adds configured globs and removes negated defaults", () => {
    const globs = protectedGlobs(["secrets/", "!yarn.lock"]);
    assert.ok(globs.includes(".env") && globs.includes("package-lock.json") && globs.includes("migrations/"));
    assert.ok(globs.includes("secrets/"));
    assert.ok(!globs.includes("yarn.lock"));
  });

  it("limits edits to allowed paths and denies protected paths unless allowed", () => {
    const { rules, scope, guard } = editRulesFor({ allowPaths: ["src/", "README.md"] });
    assert.deepEqual(scope[0], { action: "edit", resource: "*", effect: "deny" });
    assert.ok(guard.every((rule) => rule.effect === "deny"));
    assert.equal(editAllowed("src/app.js", rules), true);
    assert.equal(editAllowed("lib/app.js", rules), false);
    assert.equal(editAllowed("docs/README.md", rules), true);
    assert.equal(editAllowed("src/.env", rules), false);
    assert.equal(editAllowed("src/package-lock.json", rules), false);
    assert.equal(editAllowed("migrations/001.sql", rules), false);
    assert.equal(editAllowed("app/db/migrate/001.rb", rules), false);

    const open = editRulesFor({ allowProtected: true });
    assert.deepEqual(open.rules, []);
    const guarded = editRulesFor({});
    assert.equal(editAllowed("lib/app.js", guarded.rules), true);
    assert.equal(editAllowed(".env.local", guarded.rules), false);
    assert.equal(editAllowed("pkg/yarn.lock", guarded.rules), false);
  });

  it("replaces an earlier run's rules and keeps the session's own rules between scope and guard", () => {
    const own = { action: "edit", resource: "secrets/*", effect: "deny" };
    const old = { action: "edit", resource: "old/*", effect: "allow" };
    const scope = [{ action: "edit", resource: "*", effect: "deny" }, { action: "edit", resource: "src/*", effect: "allow" }];
    const guard = [{ action: "edit", resource: ".env", effect: "deny" }];
    assert.deepEqual(replaceRules([own, old, ...guard], [old], { scope, guard }), [...scope, own, ...guard]);
  });
});

function sessionCalls(calls, suffix) {
  return calls.filter((c) => c.path.startsWith("/api/session/") && c.path.endsWith(suffix));
}

/** A fixture whose agent writes files in the directory the session works in. */
async function editingServer(t, edits) {
  const server = await serveV2(t, {
    onPrompt: () => {
      const directory = server.calls.findLast((c) => c.path.endsWith("/prompt")).headers["x-opencode-directory"];
      for (const [file, text] of Object.entries(edits)) {
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), text);
      }
    },
  });
  return server;
}

test("a prompt with secrets is blocked before any job or request; --allow-secrets lets it through", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const blocked = await run("task", `Use ${AWS_KEY} to deploy`);
  assert.equal(blocked.exitCode, 3);
  assert.match(blocked.stderr, /looks like it contains secrets: AWS access key/);
  assert.ok(!blocked.stderr.includes(AWS_KEY));
  const piped = await run.exec({ input: `token ${GITHUB_TOKEN}\n` }, "task", "--prompt-file", "-");
  assert.equal(piped.exitCode, 3);
  assert.match(piped.stderr, /GitHub token/);
  assert.equal(calls.length, 0, "nothing reached the server");
  assert.match((await run("status")).stdout, /No OpenCode jobs/);

  const stdinTask = await run.exec({ input: "Reply with OK\n" }, "task", "--prompt-file", "-");
  assert.equal(stdinTask.exitCode, 0, stdinTask.stderr);
  assert.equal(sessionCalls(calls, "/prompt").at(-1).body.text, "Reply with OK");
  const allowed = await run("task", "--allow-secrets", `Use ${AWS_KEY} to deploy`);
  assert.equal(allowed.exitCode, 0, allowed.stderr);
  assert.match(sessionCalls(calls, "/prompt").at(-1).body.text, /AKIA/);
});

test("task sessions get edit rules for --allow-path and protected paths, keeping the session's own rules", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  fs.mkdirSync(path.join(repo, "src"));

  const limited = await run.exec({ cwd: repo }, "task", "--allow-path", "src", "--allow-path", "docs/*.md", "Edit src");
  assert.equal(limited.exitCode, 0, limited.stderr);
  assert.match(limited.stdout, /### Edit Rules\n\n- \*\*Allowed paths\*\*: src, docs\/\*\.md/);
  const rules = sessionCalls(calls, "/ses_fixture").filter((c) => c.method === "PATCH").at(-1).body.permissions;
  const index = (resource, effect) => rules.findIndex((r) => r.action === "edit" && r.resource === resource && r.effect === effect);
  assert.ok(index("*", "deny") >= 0 && index("*", "deny") < index("src/*", "allow"));
  assert.ok(index("docs/*.md", "allow") >= 0);
  assert.ok(index("src/*", "allow") < index("secrets/*", "deny"), "the session's own deny rule still wins over the scope");
  assert.ok(index("secrets/*", "deny") < index(".env", "deny"));
  assert.ok(index("*/package-lock.json", "deny") >= 0);

  const open = await run.exec({ cwd: repo }, "task", "--allow-protected", "Edit anything");
  assert.equal(open.exitCode, 0, open.stderr);
  assert.match(open.stdout, /Protected paths\*\*: edits allowed/);
  const after = sessionCalls(calls, "/ses_fixture").filter((c) => c.method === "PATCH").at(-1).body.permissions;
  assert.equal(after.filter((r) => r.action === "edit" && r.resource !== "secrets/*").length, 0, "the earlier run's rules are removed");
  assert.ok(after.some((r) => r.resource === "secrets/*"));

  const bad = await run.exec({ cwd: repo }, "task", "--allow-path", "../x", "Edit");
  assert.equal(bad.exitCode, 3);
  assert.match(bad.stderr, /must not contain/);
});

test("--isolate runs in a job worktree; apply copies the changes back and undo reverts them", async (t) => {
  const { baseUrl } = await editingServer(t, { "feature.txt": "new\n" });
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);

  const task = await run.exec({ cwd: repo }, "task", "--isolate", "Add a feature");
  assert.equal(task.exitCode, 0, task.stderr);
  const jobId = task.stdout.match(/## Job: (\S+)/)[1];
  assert.match(task.stdout, new RegExp(`### Isolated Worktree\\n\\n- \\*\\*Branch\\*\\*: opencode/${jobId}`));
  assert.match(task.stdout, /- \*\*State\*\*: pending/);
  assert.match(task.stdout, /```diff\n[\s\S]*\+\+\+ b\/feature\.txt\n@@ -0,0 \+1 @@\n\+new\n```/);
  assert.match(task.stdout, new RegExp(`apply ${jobId}`));
  assert.equal(fs.existsSync(path.join(repo, "feature.txt")), false, "the repository is untouched");

  const resumed = await run.exec({ cwd: repo }, "task", "--resume-job", jobId, "Continue");
  assert.equal(resumed.exitCode, 0, resumed.stderr);
  assert.match(resumed.stdout, new RegExp(`Branch\\*\\*: opencode/${jobId}`), "a resumed isolated session keeps its worktree");

  const apply = await run.exec({ cwd: repo }, "apply", jobId);
  assert.equal(apply.exitCode, 0, apply.stderr);
  assert.match(apply.stdout, /Applied 1 file from job .* the worktree was removed\.\n- feature\.txt/);
  assert.equal(fs.readFileSync(path.join(repo, "feature.txt"), "utf8"), "new\n");
  assert.equal(fs.existsSync(path.join(run.dataDir, "state")), true);
  const again = await run.exec({ cwd: repo }, "apply", jobId);
  assert.equal(again.exitCode, 3);
  assert.match(again.stderr, /already applied/);
  const late = await run.exec({ cwd: repo }, "task", "--resume-job", jobId, "More");
  assert.equal(late.exitCode, 3);
  assert.match(late.stderr, /was applied; start a fresh task/);

  const undo = await run.exec({ cwd: repo }, "undo", jobId, "--json");
  assert.equal(undo.exitCode, 0, undo.stderr);
  assert.deepEqual(JSON.parse(undo.stdout).files, ["feature.txt"]);
  assert.equal(fs.existsSync(path.join(repo, "feature.txt")), false);
  assert.match((await run.exec({ cwd: repo }, "result", jobId)).stdout, /- \*\*State\*\*: undone/);
});

test("discard removes an isolated job's worktree and branch", async (t) => {
  const { baseUrl } = await editingServer(t, { "drop.txt": "x\n" });
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const task = await run.exec({ cwd: repo }, "task", "--isolate", "Try something");
  const jobId = task.stdout.match(/## Job: (\S+)/)[1];
  const worktree = task.stdout.match(/- \*\*Path\*\*: (.+)/)[1].trim();
  assert.equal(fs.existsSync(path.join(worktree, "drop.txt")), true);

  const discard = await run.exec({ cwd: repo }, "discard", jobId);
  assert.equal(discard.exitCode, 0, discard.stderr);
  assert.match(discard.stdout, /Discarded job .* \(1 file dropped\)\.\n- drop\.txt/);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal((await runCommand("git", ["branch", "--list", `opencode/${jobId}`], { cwd: repo })).stdout.trim(), "");
  assert.match((await run.exec({ cwd: repo }, "undo", jobId)).stderr, /already discarded/);
});

test("undo reverts a job's own changes in the workspace and refuses when they changed since", async (t) => {
  const { baseUrl } = await editingServer(t, { "README.md": "# changed\n", "added.txt": "a\n" });
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  fs.writeFileSync(path.join(repo, "notes.txt"), "mine\n");

  const first = await run.exec({ cwd: repo }, "task", "Change things");
  assert.equal(first.exitCode, 0, first.stderr);
  const jobId = first.stdout.match(/## Job: (\S+)/)[1];
  fs.writeFileSync(path.join(repo, "added.txt"), "edited later\n");
  const conflict = await run.exec({ cwd: repo }, "undo", jobId);
  assert.equal(conflict.exitCode, 1);
  assert.match(conflict.stdout, /Nothing was reverted[\s\S]*- added\.txt/);
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "# changed\n", "nothing is written on a conflict");

  fs.writeFileSync(path.join(repo, "added.txt"), "a\n");
  const dry = await run.exec({ cwd: repo }, "undo", jobId, "--dry-run");
  assert.equal(dry.exitCode, 0, dry.stderr);
  assert.match(dry.stdout, /Undo would revert 2 files/);
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "# changed\n");

  const undo = await run.exec({ cwd: repo }, "undo", jobId);
  assert.equal(undo.exitCode, 0, undo.stderr);
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "# repo\n");
  assert.equal(fs.existsSync(path.join(repo, "added.txt")), false);
  assert.equal(fs.readFileSync(path.join(repo, "notes.txt"), "utf8"), "mine\n", "changes made before the job stay");
  assert.match((await run.exec({ cwd: repo }, "result", jobId)).stdout, /### Undone\n\nReverted 2 file\(s\)/);
  assert.match((await run.exec({ cwd: repo }, "undo", jobId)).stderr, /already undone/);
  assert.match((await run.exec({ cwd: repo }, "discard", jobId)).stderr, /did not run isolated/);
  assert.match((await run.exec({ cwd: repo }, "undo")).stderr, /Name the job/);
});

test("--isolate needs a git repository", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const result = await run("task", "--isolate", "Do it");
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /--isolate needs a git repository/);
  assert.equal(sessionCalls(calls, "/prompt").length, 0);
});
