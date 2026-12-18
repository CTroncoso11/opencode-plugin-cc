import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, test, type TestContext } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir } from "./helpers.mjs";
import { field, jsonField, records } from "./support.ts";
import { cli, serveV2, type RecordedCall, type V2Fixture, type V2Options } from "./v2-fixture.mjs";
import { CompanionError } from "../plugins/opencode/src/lib/errors.ts";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";
import { assertNoSecrets, scanSecrets } from "../plugins/opencode/src/lib/secret-scan.ts";
import {
  editAllowed, editRulesFor, expandPathGlob, normalizePathGlob, protectedGlobs, replaceRules, wildcardMatch, type PermissionRule,
} from "../plugins/opencode/src/lib/path-rules.ts";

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
    for (const finding of findings) assert.match(finding.preview, /^(?:.{2})?\*{3}$/);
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
      "postgres://postgres:postgres@db.internal:5432/app",
      "DATABASE_URL=postgres://app:s3cretpw@localhost:5432/app",
      "redis://default:hunter2pw@127.0.0.1:6379",
    ].join("\n");
    assert.deepEqual(scanSecrets(text), []);
  });

  it("never shows a short secret, and at most 2 characters of a long one", () => {
    assert.deepEqual(scanSecrets("https://u:abcd@example.com/x"), [{ kind: "password in URL", line: 1, preview: "***" }]);
    assert.equal(scanSecrets(`use ${GITHUB_TOKEN}`)[0]?.preview, "gh***");
  });

  it("blocks with a usage error unless allowed", () => {
    assert.throws(() => assertNoSecrets(`use ${AWS_KEY}`), (error: unknown) => {
      assert.ok(error instanceof CompanionError);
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
    assert.equal(normalizePathGlob(path.resolve("/repo", "src"), path.resolve("/repo")), "./src", "an absolute path is anchored");
    assert.equal(normalizePathGlob(path.resolve("/repo", "src/a.ts"), path.resolve("/repo")), "src/a.ts");
    assert.equal(normalizePathGlob("./README.md"), "./README.md");
    assert.equal(normalizePathGlob("./docs/"), "./docs/");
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
    assert.deepEqual(expandPathGlob("./README.md"), ["README.md"]);
    assert.deepEqual(expandPathGlob("./docs", root), ["docs/*"]);
  });

  it("anchors ./ globs at the root, and * crosses folders", () => {
    const { rules } = editRulesFor({ allowPaths: ["./README.md", "src/*.ts"] });
    assert.equal(editAllowed("README.md", rules), true);
    assert.equal(editAllowed("docs/README.md", rules), false);
    assert.equal(editAllowed("src/a/b.ts", rules), true);
    const loose = editRulesFor({ allowPaths: ["README.md"] });
    assert.equal(editAllowed("docs/README.md", loose.rules), true);
  });

  it("protects defaults, adds configured globs and removes negated defaults", () => {
    const globs = protectedGlobs(["secrets/", "!yarn.lock"]);
    assert.ok(globs.includes(".env*") && globs.includes("package-lock.json") && globs.includes("migrations/"));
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
    for (const file of [".env", ".envrc", ".env-prod", "app/.env_local", "ios/Podfile.lock", "mix.lock", "Package.resolved", "gradle.lockfile"]) {
      assert.equal(editAllowed(file, guarded.rules), false, file);
    }
    assert.equal(editAllowed("environment.ts", guarded.rules), true);
  });

  it("replaces an earlier run's rules and keeps the session's own rules between scope and guard", () => {
    const own: PermissionRule = { action: "edit", resource: "secrets/*", effect: "deny" };
    const old: PermissionRule = { action: "edit", resource: "old/*", effect: "allow" };
    const scope: PermissionRule[] = [{ action: "edit", resource: "*", effect: "deny" }, { action: "edit", resource: "src/*", effect: "allow" }];
    const guard: PermissionRule[] = [{ action: "edit", resource: ".env", effect: "deny" }];
    assert.deepEqual(replaceRules([own, old, ...guard], [old], { scope, guard }), [...scope, own, ...guard]);
  });
});

function sessionCalls(calls: ReadonlyArray<RecordedCall>, suffix: string): RecordedCall[] {
  return calls.filter((c) => c.path.startsWith("/api/session/") && c.path.endsWith(suffix));
}

/** The text of the last prompt the server received. */
const lastPromptText = (calls: ReadonlyArray<RecordedCall>): unknown => field(sessionCalls(calls, "/prompt").at(-1)?.body, "text");

/** The permissions of the last session update. */
const lastPermissions = (calls: ReadonlyArray<RecordedCall>) =>
  records(field(sessionCalls(calls, "/ses_fixture").filter((c) => c.method === "PATCH").at(-1)?.body, "permissions"));

/** The first capture of `pattern` in `text`; fails the test when it does not match. */
function capture(text: string, pattern: RegExp): string {
  const value = pattern.exec(text)?.[1];
  assert.ok(value, `no match for ${pattern}`);
  return value;
}

interface EditingOptions extends V2Options {
  readonly others?: Readonly<Record<string, string>>;
}

/**
 * A fixture whose agent writes files in the directory the session works in.
 * `others` are written at the same time by someone else: the session's step
 * snapshot does not list them. `snapshotFiles: null` reports no snapshots.
 */
async function editingServer(t: TestContext, edits: Readonly<Record<string, string>>, { others = {}, snapshotFiles = Object.keys(edits), ...options }: EditingOptions = {}): Promise<V2Fixture> {
  return serveV2(t, {
    ...options,
    snapshotFiles,
    onPrompt: (_text, { directory = "" }) => {
      for (const [file, text] of Object.entries({ ...edits, ...others })) {
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), text);
      }
    },
  });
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
  assert.equal(lastPromptText(calls), "Reply with OK");
  const allowed = await run("task", "--allow-secrets", `Use ${AWS_KEY} to deploy`);
  assert.equal(allowed.exitCode, 0, allowed.stderr);
  assert.match(String(lastPromptText(calls)), /AKIA/);
});

test("task sessions get edit rules for --allow-path and protected paths, keeping the session's own rules", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  fs.mkdirSync(path.join(repo, "src"));

  const limited = await run.exec({ cwd: repo }, "task", "--allow-path", "src", "--allow-path", "docs/*.md", "Edit src");
  assert.equal(limited.exitCode, 0, limited.stderr);
  assert.match(limited.stdout, /### Edit Rules\n\n- \*\*Allowed paths\*\*: src, docs\/\*\.md/);
  const rules = lastPermissions(calls);
  const index = (resource: string, effect: string) => rules.findIndex((r) => r["action"] === "edit" && r["resource"] === resource && r["effect"] === effect);
  assert.ok(index("*", "deny") >= 0 && index("*", "deny") < index("src/*", "allow"));
  assert.ok(index("docs/*.md", "allow") >= 0);
  assert.ok(index("src/*", "allow") < index("secrets/*", "deny"), "the session's own deny rule still wins over the scope");
  assert.ok(index("secrets/*", "deny") < index(".env*", "deny"));
  assert.ok(index("*/package-lock.json", "deny") >= 0);

  const open = await run.exec({ cwd: repo }, "task", "--allow-protected", "Edit anything");
  assert.equal(open.exitCode, 0, open.stderr);
  assert.match(open.stdout, /Protected paths\*\*: edits allowed/);
  const after = lastPermissions(calls);
  assert.equal(after.filter((r) => r["action"] === "edit" && r["resource"] !== "secrets/*").length, 0, "the earlier run's rules are removed");
  assert.ok(after.some((r) => r["resource"] === "secrets/*"));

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
  const jobId = jobIdOf(task.stdout);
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
  assert.deepEqual(jsonField(undo.stdout, "files"), ["feature.txt"]);
  assert.equal(fs.existsSync(path.join(repo, "feature.txt")), false);
  assert.match((await run.exec({ cwd: repo }, "result", jobId)).stdout, /- \*\*State\*\*: undone/);
});

test("discard removes an isolated job's worktree and branch", async (t) => {
  const { baseUrl } = await editingServer(t, { "drop.txt": "x\n" });
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const task = await run.exec({ cwd: repo }, "task", "--isolate", "Try something");
  const jobId = jobIdOf(task.stdout);
  const worktree = capture(task.stdout, /- \*\*Path\*\*: (.+)/).trim();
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
  const jobId = jobIdOf(first.stdout);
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
  const outside = createTmpDir("opencode-no-repo");
  t.after(() => cleanupTmpDir(outside));
  const result = await run.exec({ cwd: outside }, "task", "--isolate", "--cwd", outside, "Do it");
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /Worktree isolation .* needs a git repository/);
  assert.equal(sessionCalls(calls, "/prompt").length, 0);
});

function jobIdOf(stdout: string): string {
  return capture(stdout, /## Job: (\S+)/);
}

async function refsUnder(repo: string, prefix: string): Promise<string[]> {
  return (await runCommand("git", ["for-each-ref", "--format=%(refname)", prefix], { cwd: repo })).stdout.split(/\r?\n/).filter(Boolean);
}

test("undo reverts only what OpenCode changed; other changes made while the job ran stay", async (t) => {
  const { baseUrl } = await editingServer(t, { "c.txt": "job\n" }, { others: { "user.txt": "mine\n", "README.md": "# user edit\n" } });
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);

  const task = await run.exec({ cwd: repo }, "task", "--allow-path", "c.txt", "Create c");
  assert.equal(task.exitCode, 0, task.stderr);
  assert.doesNotMatch(task.stdout, /changed outside the edit rules/, "other people's changes are not blamed on the job");
  const jobId = jobIdOf(task.stdout);
  const pins = (await refsUnder(repo, "refs/opencode/")).filter((ref) => ref.includes(`/jobs/${jobId}/`)).sort();
  assert.equal(pins.length, 2, "the snapshots are pinned against git gc");
  assert.match(pins[0] ?? "", new RegExp(`^refs/opencode/[0-9a-f]{16}/jobs/${jobId}/after$`), "the pins are kept apart per workspace");
  assert.match(pins[1] ?? "", new RegExp(`/jobs/${jobId}/before$`));

  const dry = await run.exec({ cwd: repo }, "undo", jobId, "--dry-run", "--json");
  assert.equal(dry.exitCode, 0, dry.stderr);
  const plan: unknown = JSON.parse(dry.stdout);
  assert.deepEqual(field(plan, "files"), ["c.txt"]);
  assert.deepEqual(field(plan, "skipped"), ["README.md", "user.txt"]);
  assert.equal(field(plan, "unverified"), false);

  const undo = await run.exec({ cwd: repo }, "undo", jobId);
  assert.equal(undo.exitCode, 0, undo.stderr);
  assert.match(undo.stdout, /reverted 1 file[\s\S]*Left alone: [\s\S]*- README\.md\n- user\.txt/);
  assert.equal(fs.existsSync(path.join(repo, "c.txt")), false);
  assert.equal(fs.readFileSync(path.join(repo, "user.txt"), "utf8"), "mine\n");
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "# user edit\n");
  assert.deepEqual((await refsUnder(repo, "refs/opencode/")).filter((ref) => ref.includes(`/${jobId}/`)), [], "undo drops the pins");
  assert.match((await run.exec({ cwd: repo }, "result", jobId)).stdout, /Left alone \(changed while the job ran, but not by OpenCode\): README\.md, user\.txt/);
});

test("without step snapshots from the server, undo covers every change and says so", async (t) => {
  const { baseUrl } = await editingServer(t, { "c.txt": "job\n" }, { others: { "user.txt": "mine\n" }, snapshotFiles: null });
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const jobId = jobIdOf((await run.exec({ cwd: repo }, "task", "Create c")).stdout);
  const dry = await run.exec({ cwd: repo }, "undo", jobId, "--dry-run");
  assert.equal(dry.exitCode, 0, dry.stderr);
  assert.match(dry.stdout, /Undo would revert 2 files[\s\S]*did not report which files the job changed/);
});

test("a cancelled in-place job can still be undone", async (t) => {
  const { baseUrl } = await editingServer(t, { "c.txt": "job\n" }, { active: true });
  const run = cli(t, baseUrl, { OPENCODE_PROMPT_TIMEOUT_MS: "60000" });
  const repo = await createGitRepo(t);
  const started = await run.exec({ cwd: repo }, "task", "--background", "Create c");
  assert.equal(started.exitCode, 0, started.stderr);
  const jobId = capture(started.stdout, /background: (\S+)/);
  for (let i = 0; i < 200 && !fs.existsSync(path.join(repo, "c.txt")); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.existsSync(path.join(repo, "c.txt")), true, "the worker sent the prompt");

  const cancel = await run.exec({ cwd: repo }, "cancel", jobId);
  assert.equal(cancel.exitCode, 0, cancel.stderr);
  const dry = await run.exec({ cwd: repo }, "undo", jobId, "--dry-run", "--json");
  assert.equal(dry.exitCode, 0, dry.stderr);
  assert.deepEqual(jsonField(dry.stdout, "files"), ["c.txt"]);
  const undo = await run.exec({ cwd: repo }, "undo", jobId);
  assert.equal(undo.exitCode, 0, undo.stderr);
  assert.equal(fs.existsSync(path.join(repo, "c.txt")), false);
});

/** An isolated task applied with --keep: its job ID, its kept worktree, and a reader of its branch. */
async function keptApply(t: TestContext) {
  const { baseUrl } = await editingServer(t, { "feature.txt": "new\n" });
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const task = await run.exec({ cwd: repo }, "task", "--isolate", "Add a feature");
  const jobId = jobIdOf(task.stdout);
  const worktree = capture(task.stdout, /- \*\*Path\*\*: (.+)/).trim();
  const kept = await run.exec({ cwd: repo }, "apply", jobId, "--keep");
  assert.match(kept.stdout, /the worktree is kept at/);
  assert.equal(fs.existsSync(worktree), true);
  const branch = async () => (await runCommand("git", ["branch", "--list", `opencode/${jobId}`], { cwd: repo })).stdout.trim();
  return { run, repo, jobId, worktree, branch };
}

test("after apply --keep, undo removes the kept worktree and branch", async (t) => {
  const { run, repo, jobId: firstId, worktree: firstPath, branch } = await keptApply(t);
  const undo = await run.exec({ cwd: repo }, "undo", firstId);
  assert.equal(undo.exitCode, 0, undo.stderr);
  assert.equal(fs.existsSync(path.join(repo, "feature.txt")), false);
  assert.equal(fs.existsSync(firstPath), false, "undo removes the kept worktree");
  assert.equal(await branch(), "");
  assert.match((await run.exec({ cwd: repo }, "discard", firstId)).stderr, /already undone/);
});

test("after apply --keep, discard removes the kept worktree and branch and keeps the changes", async (t) => {
  const { run, repo, jobId: secondId, worktree: secondPath, branch } = await keptApply(t);
  const discard = await run.exec({ cwd: repo }, "discard", secondId);
  assert.equal(discard.exitCode, 0, discard.stderr);
  assert.match(discard.stdout, /Removed job .* leftover worktree and branch .*; its changes stay applied in the workspace\./);
  assert.doesNotMatch(discard.stdout, /dropped/);
  assert.equal(fs.existsSync(secondPath), false);
  assert.equal(await branch(), "");
  assert.equal(fs.readFileSync(path.join(repo, "feature.txt"), "utf8"), "new\n");
  assert.match((await run.exec({ cwd: repo }, "discard", secondId)).stderr, /already applied/);
});

test("--allow-path outside the workspace is rejected before any job or request", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const result = await run.exec({ cwd: repo }, "task", "--allow-path", path.resolve(repo, "..", "elsewhere"), "Edit");
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /outside the workspace/);
  assert.equal(calls.length, 0);
  assert.match((await run.exec({ cwd: repo }, "status")).stdout, /No OpenCode jobs/);

  const inside = await run.exec({ cwd: repo }, "task", "--allow-path", path.join(repo, "README.md"), "Edit");
  assert.equal(inside.exitCode, 0, inside.stderr);
  assert.match(inside.stdout, /Allowed paths\*\*: \.\/README\.md/);
});

test("a task removes the snapshot refs of its workspace's jobs that are no longer recorded, and no other workspace's", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const repo = await createGitRepo(t);
  const first = await run.exec({ cwd: repo }, "task", "Reply");
  assert.equal(first.exitCode, 0, first.stderr);
  const own = (await refsUnder(repo, "refs/opencode/")).find((ref) => ref.includes(`/jobs/${jobIdOf(first.stdout)}/`));
  assert.ok(own);
  const root = own.slice(0, own.indexOf("/jobs/") + "/jobs".length);
  const tree = (await runCommand("git", ["rev-parse", "HEAD^{tree}"], { cwd: repo })).stdout.trim();
  const others = ["refs/opencode/0123456789abcdef/jobs/task-other/before", "refs/opencode/jobs/task-legacy/before"];
  for (const ref of [`${root}/task-gone/before`, ...others]) await runCommand("git", ["update-ref", ref, tree], { cwd: repo });
  const task = await run.exec({ cwd: repo }, "task", "Reply");
  assert.equal(task.exitCode, 0, task.stderr);
  assert.deepEqual(await refsUnder(repo, `${root}/task-gone/`), []);
  for (const ref of others) assert.deepEqual(await refsUnder(repo, ref), [ref], "refs another worktree pinned stay");
});
