import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { field, jsonField, records, usageError } from "./support.ts";
import { cli, serveV2, type RecordedCall } from "./v2-fixture.mjs";
import { filterJobs, parseLimit, parseStatusFilter } from "../plugins/opencode/src/lib/job-filters.ts";
import { jobTitle, type TitledJob } from "../plugins/opencode/src/lib/jobs.ts";
import { applyRecipe, BUILTIN_RECIPES } from "../plugins/opencode/src/lib/recipes.ts";
import { promptFiles, resolveAttachments } from "../plugins/opencode/src/lib/attachments.ts";
import { notificationCommand } from "../plugins/opencode/src/lib/notify.ts";
import { collectRules, mergeBlock, removeBlock, renderBlock, BLOCK_START } from "../plugins/opencode/src/lib/rules-sync.ts";
import { formatStatusline } from "../plugins/opencode/src/core/commands/statusline.ts";
import { isPathInside } from "../plugins/opencode/src/lib/fs.ts";
import { type AgentInfo } from "../plugins/opencode/src/lib/opencode-server.ts";
import { validateAgent } from "./promise-api/opencode.ts";
import { renderResult } from "../plugins/opencode/src/lib/render.ts";
import { sessionDeepLink } from "../plugins/opencode/src/lib/report-sections/ux.ts";

function tmp(t: TestContext, prefix: string): string {
  const dir = createTmpDir(prefix);
  t.after(() => cleanupTmpDir(dir));
  return fs.realpathSync.native(dir);
}

function promptCalls(calls: ReadonlyArray<RecordedCall>): RecordedCall[] {
  return calls.filter((c) => c.path.endsWith("/prompt"));
}

const lastPromptText = (calls: ReadonlyArray<RecordedCall>): unknown => field(promptCalls(calls).at(-1)?.body, "text");

const lastBody = (calls: ReadonlyArray<RecordedCall>, suffix: string): unknown => calls.filter((c) => c.path.endsWith(suffix)).at(-1)?.body;

const jobIdIn = (stdout: string): string => {
  const id = /## Job: (\S+)/.exec(stdout)?.[1];
  assert.ok(id, stdout);
  return id;
};

describe("job filters", () => {
  const jobs = [
    { id: "a", status: "running", title: "Fix login" },
    { id: "b", status: "completed", request: { flags: { title: "Write docs" } } },
    { id: "c", status: "failed", recipe: "tests" },
    { id: "d", status: "cancelled" },
  ];

  it("titles come from --title or the recipe, never from the prompt", () => {
    assert.equal(jobTitle(jobs[1]), "Write docs");
    assert.equal(jobTitle(jobs[2]), "tests recipe");
    const untitled: TitledJob = { request: { taskText: "secret prompt" } };
    assert.equal(jobTitle(untitled), null);
  });

  it("filters by status, status group and title", () => {
    const ids = (filters: Parameters<typeof filterJobs>[1]) => filterJobs(jobs, filters).map((j) => j.id);
    assert.deepEqual(ids({ status: ["active"] }), ["a"]);
    assert.deepEqual(ids({ status: ["finished"] }), ["b", "c", "d"]);
    assert.deepEqual(ids({ status: parseStatusFilter("Failed, cancelled") }), ["c", "d"]);
    assert.deepEqual(ids({ title: "DOCS" }), ["b"]);
    assert.deepEqual(ids({ status: ["finished"], title: "fix" }), []);
  });

  it("rejects bad --status and --limit values", () => {
    assert.throws(() => parseStatusFilter("done!"), usageError(/--status needs/));
    assert.throws(() => parseLimit("0"), usageError(/--limit needs/));
    assert.equal(parseLimit("3"), 3);
    assert.equal(parseLimit(undefined), null);
  });
});

describe("recipes", () => {
  it("puts the task at {{task}} or after the template", () => {
    assert.equal(applyRecipe("Do {{task}} now", "X"), "Do X now");
    assert.equal(applyRecipe("Template\n", "X"), "Template\n\nX");
    for (const name of ["tests", "bugfix", "refactor", "docs"]) assert.match(BUILTIN_RECIPES[name]?.prompt ?? "", /\{\{task\}\}/);
  });
});

describe("attachments", () => {
  it("accepts files and folders inside the workspace only", (t) => {
    const workspace = tmp(t, "attach-ws");
    const outside = tmp(t, "attach-out");
    fs.mkdirSync(path.join(workspace, "src"));
    fs.writeFileSync(path.join(workspace, "src", "a.js"), "x");
    fs.writeFileSync(path.join(outside, "b.js"), "x");
    const files = resolveAttachments(["src/a.js", "src", path.join(workspace, "src", "a.js")], workspace, workspace);
    assert.deepEqual(files, [path.join(workspace, "src", "a.js"), path.join(workspace, "src")]);
    assert.throws(() => resolveAttachments([path.join(outside, "b.js")], workspace, workspace), usageError(/outside the workspace/));
    assert.throws(() => resolveAttachments(["../missing-ux-file-7"], workspace, workspace), usageError(/no such file/));
    assert.throws(() => resolveAttachments(["missing.js"], workspace, workspace), usageError(/no such file/));
    const [part] = promptFiles([files[0] ?? ""]);
    assert.equal(part?.name, "a.js");
    assert.equal(fileURLToPath(part?.uri ?? ""), files[0]);
  });
});

describe("notifications", () => {
  it("builds a command for each platform without putting text in a script", () => {
    const win = notificationCommand("win32", "Title 'x'", "Body $(evil)");
    assert.equal(win.command, "powershell.exe");
    const script = Buffer.from(win.args.at(-1) ?? "", "base64").toString("utf16le");
    assert.match(script, /ToastNotificationManager/);
    assert.doesNotMatch(script, /evil/);
    assert.deepEqual(win.env, { OPENCODE_NOTIFY_TITLE: "Title 'x'", OPENCODE_NOTIFY_BODY: "Body $(evil)" });
    const mac = notificationCommand("darwin", "T", "B");
    assert.equal(mac.command, "osascript");
    assert.deepEqual(mac.args.slice(-2), ["T", "B"]);
    const linux = notificationCommand("linux", "T", "-B");
    assert.deepEqual(linux, { command: "notify-send", args: ["--app-name=OpenCode", "--", "T", "-B"] });
    assert.ok((notificationCommand("linux", "T", "x".repeat(500)).args.at(-1) ?? "").length <= 240);
  });
});

describe("rules sync", () => {
  it("inlines imports inside the workspace and replaces only the managed block", (t) => {
    const workspace = tmp(t, "rules");
    fs.writeFileSync(path.join(workspace, "CLAUDE.md"), "# Rules\n\n- be brief\n@docs/extra.md\n@../outside.md\n\n```\n@docs/extra.md\n```\n");
    fs.mkdirSync(path.join(workspace, "docs"));
    fs.writeFileSync(path.join(workspace, "docs", "extra.md"), "- extra rule\n@../CLAUDE.md\n");
    const rules = collectRules(workspace);
    assert.equal(rules.length, 1);
    const text = rules[0]?.text ?? "";
    assert.match(text, /- be brief\n- extra rule\n/);
    assert.match(text, /@\.\.\/outside\.md/, "imports outside the workspace stay as written");
    assert.match(text, /```\n@docs\/extra\.md\n```/, "code blocks are not expanded");

    const block = renderBlock(rules);
    assert.equal(mergeBlock(null, block), block);
    const appended = mergeBlock("# Agents\r\n\r\nmine\r\n", block);
    assert.match(appended, /^# Agents\r\n\r\nmine\r\n\r\n<!-- BEGIN/);
    assert.ok(!/[^\r]\n/.test(appended), "keeps CRLF line ends");
    const replaced = mergeBlock(appended, renderBlock([{ source: "CLAUDE.md", text: "new" }]));
    assert.equal(replaced.split(BLOCK_START).length, 2);
    assert.match(replaced, /mine/);
    assert.match(replaced, /new/);
    assert.equal(removeBlock(replaced), "# Agents\r\n\r\nmine\r\n");
    assert.equal(removeBlock(block), "");
  });
});

describe("paths", () => {
  it("a child whose name starts with .. is inside the workspace", () => {
    const root = path.resolve("ws");
    assert.ok(isPathInside(root, path.join(root, "..cache", "x")));
    assert.ok(isPathInside(root, path.join(root, "..notes.md")));
    assert.ok(isPathInside(root, root));
    assert.ok(!isPathInside(root, path.join(root, "..", "x")));
    assert.ok(!isPathInside(root, path.dirname(root)));
  });
});

describe("agent validation", () => {
  it("reads the list again while the server is still loading the directory", async () => {
    const build: AgentInfo = {
      id: "build", name: "build", mode: "primary", hidden: false, permissions: [], request: { settings: {}, headers: {}, body: {} },
    };
    const answers: Array<{ data: AgentInfo[] }> = [{ data: [] }, { data: [build] }];
    const client = { listAgents: () => Promise.resolve(answers.shift() ?? { data: [build] }) };
    await assert.rejects(validateAgent(client, "nonexistent-agent"), /Unknown agent "nonexistent-agent"\. Agents: build\./);
    await validateAgent({ listAgents: () => Promise.reject(new Error("down")) }, "anything");
  });
});

describe("rules sync with the target imported", () => {
  it("leaves out an import of the target and a source that is the target", (t) => {
    const workspace = tmp(t, "rules-self");
    const target = path.join(workspace, "AGENTS.md");
    fs.writeFileSync(target, "# Project rules\n- be nice\n");
    fs.writeFileSync(path.join(workspace, "CLAUDE.md"), "@AGENTS.md\n\n- claude only rule\n");
    assert.deepEqual(collectRules(workspace, undefined, target), [{ source: "CLAUDE.md", text: "- claude only rule" }]);

    fs.mkdirSync(path.join(workspace, ".claude"));
    try {
      fs.symlinkSync(target, path.join(workspace, ".claude", "CLAUDE.md"), "file");
    } catch {
      return;
    }
    assert.deepEqual(collectRules(workspace, undefined, target).map((rule) => rule.source), ["CLAUDE.md"]);
  });
});

describe("report and statusline", () => {
  it("the report has the deep link, title and a follow-up hint", () => {
    const output = renderResult({
      id: "task-1", type: "task", status: "completed", opencodeSessionId: "ses_1", title: "Fix login",
      recipe: "bugfix", parentJobId: "task-0", files: ["src/a.js"],
    }, { rendered: "done" });
    for (const line of ["- **Title**: Fix login", "- **Recipe**: bugfix", "- **Follow-up of**: task-0",
      "- **Attached**: src/a.js", "- **Open in OpenCode**: opencode://session/ses_1", '- **Continue**: followup task-1 "<message>"']) {
      assert.ok(output.includes(line), line);
    }
    assert.ok(output.indexOf("**Title**") > output.indexOf("**Files Changed**"));
    assert.ok(output.indexOf("**Title**") < output.indexOf("### Output"));
    assert.equal(sessionDeepLink(null), null);
    assert.ok(!renderResult({ id: "r", type: "review", status: "running" }, null).includes("Continue"));
  });

  it("formats the status line", () => {
    assert.equal(formatStatusline({ running: 0, today: { jobs: 0, failed: 0, costUSD: 0 }, dailyBudgetUSD: null }), "OpenCode: idle");
    assert.equal(formatStatusline({ running: 2, today: { jobs: 3, failed: 1, costUSD: 0.125 }, dailyBudgetUSD: 5 }),
      "OpenCode: 2 running | today $0.13/$5.00 (3 jobs, 1 failed)");
    assert.equal(formatStatusline({ running: 0, today: { jobs: 1, failed: 0, costUSD: 0 }, dailyBudgetUSD: null }),
      "OpenCode: idle | today $0.00 (1 job)");
    assert.equal(formatStatusline({ running: 1, today: { jobs: 1, failed: 0, costUSD: 0.0004 }, dailyBudgetUSD: null }),
      "OpenCode: 1 running | today <$0.01 (1 job)");
    assert.equal(formatStatusline({ running: 0, stale: 1, today: { jobs: 0, failed: 0, costUSD: 0 }, dailyBudgetUSD: null }),
      "OpenCode: idle, 1 stale");
  });
});

test("task --title --recipe --file: the prompt, attachments and job fields; status filters", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const workspace = fs.realpathSync.native(run.dataDir);
  fs.mkdirSync(path.join(workspace, "src"));
  fs.writeFileSync(path.join(workspace, "src", "a.js"), "export const a = 1;\n");

  const done = await run("task", "--title", " Parser tests ", "--recipe", "tests", "--file", "src/a.js", "--file", "src", "the parser");
  assert.equal(done.exitCode, 0, done.stderr);
  const body = promptCalls(calls)[0]?.body;
  const text = String(field(body, "text"));
  assert.match(text, /^Write or extend automated tests/);
  assert.match(text, /Target:\nthe parser$/);
  const files = records(field(body, "files"));
  assert.deepEqual(files.map((f) => f["name"]), ["a.js", "src"]);
  assert.equal(fileURLToPath(String(files[0]?.["uri"])), path.join(workspace, "src", "a.js"));
  for (const line of ["- **Title**: Parser tests", "- **Recipe**: tests", "- **Attached**: src/a.js, src", "- **Open in OpenCode**: opencode://session/ses_fixture"]) {
    assert.ok(done.stdout.includes(line), line);
  }

  assert.equal((await run("task", "--recipe", "nope", "x")).exitCode, 3);
  const outside = await run("task", "--file", "../elsewhere.txt", "x");
  assert.equal(outside.exitCode, 3);
  assert.match(outside.stderr, /--file \.\.\/elsewhere\.txt: no such file/);
  assert.equal((await run("task", "--title", "  ", "x")).exitCode, 3);

  await run("config", "--scope", "workspace", "--set", 'recipes.ask={"prompt":"Answer only: {{task}}","agent":"plan"}');
  const asked = await run("task", "--recipe", "ask", "--title", "Question", "why");
  assert.equal(asked.exitCode, 0, asked.stderr);
  assert.equal(lastPromptText(calls), "Answer only: why");
  assert.match(asked.stdout, /- \*\*Agent\*\*: plan/);

  const recent = async (...args: string[]) => records(jsonField((await run("status", "--json", ...args)).stdout, "recent"));
  const all = (await run("status", "--json")).stdout;
  assert.equal(jsonField(all, "schemaVersion"), 3);
  assert.deepEqual(records(jsonField(all, "recent")).map((j) => j["title"]), ["Question", "Parser tests"]);
  assert.deepEqual((await recent("--title", "parser")).map((j) => j["title"]), ["Parser tests"]);
  assert.equal((await recent("--limit", "1")).length, 1);
  assert.equal((await recent("--status", "failed")).length, 0);
  assert.equal((await recent("--status", "completed,failed")).length, 2);
  const listed = await run("status", "--title", "nothing-matches");
  assert.match(listed.stdout, /No OpenCode jobs match the filters/);
  assert.match((await run("status")).stdout, /"Parser tests"/);
  assert.equal((await run("status", "--limit", "x")).exitCode, 3);
});

test("status --all lists jobs of every workspace", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const other = tmp(t, "ux-other");
  assert.equal((await run("task", "--title", "here", "x")).exitCode, 0);
  assert.equal((await run("task", "--cwd", other, "--title", "there", "x")).exitCode, 0);
  const local = records(jsonField((await run("status", "--json")).stdout, "recent"));
  assert.deepEqual(local.map((j) => j["title"]), ["here"]);
  const every = records(jsonField((await run("status", "--json", "--all")).stdout, "recent"));
  assert.deepEqual(every.map((j) => String(j["title"])).sort(), ["here", "there"]);
  const there = every.find((j) => j["workspace"] === other);
  const own = records(jsonField((await run("status", "--json", "--cwd", other)).stdout, "recent"))[0];
  assert.equal(there?.["logFile"], own?.["logFile"], "a job's log path is under its own workspace's state");
  const text = (await run("status", "--all")).stdout;
  assert.ok(text.includes(`[${other}]`), text);

  const review = await run("review", "--title", " Review one ");
  assert.equal(review.exitCode, 0, review.stderr);
  assert.ok(review.stdout.includes("- **Title**: Review one"));
  assert.ok(!review.stdout.includes("**Continue**"), "reviews have no follow-up hint");
});

test("followup continues the job's session with its agent and model", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const elsewhere = tmp(t, "ux-elsewhere");
  const first = await run("task", "--agent", "plan", "--model", "vendor/requested", "--title", "Look", "Inspect it");
  assert.equal(first.exitCode, 0, first.stderr);
  const parentId = jobIdIn(first.stdout);
  const sessionsCreated = () => calls.filter((c) => c.path === "/api/session" && c.method === "POST").length;
  const sessionsBefore = sessionsCreated();

  const next = await run.exec({ cwd: elsewhere }, "followup", parentId.slice(0, -2), "Now", "explain");
  assert.equal(next.exitCode, 0, next.stderr);
  assert.equal(sessionsCreated(), sessionsBefore, "no new session");
  assert.equal(lastPromptText(calls), "Now explain");
  assert.deepEqual(lastBody(calls, "/agent"), { agent: "plan" });
  assert.deepEqual(field(lastBody(calls, "/model"), "model"), { providerID: "vendor", id: "requested" });
  assert.ok(next.stdout.includes(`- **Follow-up of**: ${parentId}`), next.stdout);
  assert.ok(next.stdout.includes("- **Title**: Look"));
  const shown = (await run("status", jobIdIn(next.stdout), "--json")).stdout;
  assert.equal(jsonField(shown, "job", "parentJobId"), parentId);

  fs.writeFileSync(path.join(elsewhere, "next.md"), "From the file");
  await run("config", "--set", 'recipes.cheap={"prompt":"{{task}}","model":"env/model"}');
  const viaRecipe = await run.exec({ cwd: elsewhere }, "followup", parentId, "--cwd", run.dataDir, "--recipe", "cheap", "--prompt-file", "next.md");
  assert.equal(viaRecipe.exitCode, 0, viaRecipe.stderr);
  assert.equal(lastPromptText(calls), "From the file", "a relative --prompt-file is read from the current folder, as in task");
  assert.deepEqual(field(lastBody(calls, "/model"), "model"), { providerID: "env", id: "model" }, "the recipe's model replaces the inherited one");

  assert.equal((await run("followup", parentId)).exitCode, 3);
  assert.equal((await run("followup", parentId, "--fresh", "x")).exitCode, 3);
  assert.equal((await run("followup", "task-missing", "x")).exitCode, 4);
});

test("sync-rules writes, checks and removes the managed block of AGENTS.md", async (t) => {
  const run = cli(t, "http://127.0.0.1:9");
  const workspace = run.dataDir;
  const agents = path.join(workspace, "AGENTS.md");
  assert.equal((await run("sync-rules")).exitCode, 4, "no CLAUDE.md yet");

  fs.writeFileSync(path.join(workspace, "CLAUDE.md"), "- rule one\n");
  fs.writeFileSync(agents, "# Agents\n\nhand-written\n");
  const added = await run("sync-rules", "--json");
  assert.equal(added.exitCode, 0, added.stderr);
  assert.deepEqual(jsonField(added.stdout), { target: "AGENTS.md", sources: ["CLAUDE.md"], outcome: "added", written: true, upToDate: false });
  assert.match(fs.readFileSync(agents, "utf8"), /^# Agents\n\nhand-written\n\n<!-- BEGIN[^\n]*-->\n\n<!-- source: CLAUDE.md -->\n\n- rule one\n\n<!-- END/);

  assert.equal((await run("sync-rules", "--check")).exitCode, 0);
  fs.writeFileSync(path.join(workspace, "CLAUDE.md"), "- rule two\n");
  const stale = await run("sync-rules", "--check");
  assert.equal(stale.exitCode, 1);
  assert.match(stale.stdout, /out of date/);
  assert.match((await run("sync-rules", "--dry-run")).stdout, /rule two/);
  assert.doesNotMatch(fs.readFileSync(agents, "utf8"), /rule two/, "--dry-run writes nothing");
  assert.match((await run("sync-rules")).stdout, /Updated the managed rules block in AGENTS\.md/);
  assert.match((await run("sync-rules")).stdout, /already up to date/);

  assert.match((await run("sync-rules", "--remove")).stdout, /Removed/);
  assert.equal(fs.readFileSync(agents, "utf8"), "# Agents\n\nhand-written\n");
  assert.equal((await run("sync-rules", "--target", "../x.md")).exitCode, 3);
  assert.equal((await run("sync-rules", "--source", "AGENTS.md")).exitCode, 3);
});

test("sync-rules is stable when CLAUDE.md imports AGENTS.md", async (t) => {
  const run = cli(t, "http://127.0.0.1:9");
  const workspace = run.dataDir;
  const agents = path.join(workspace, "AGENTS.md");
  fs.writeFileSync(agents, "# Project rules\n- be nice\n");
  fs.writeFileSync(path.join(workspace, "CLAUDE.md"), "@AGENTS.md\n\n- claude only rule\n");
  for (let i = 0; i < 3; i++) assert.equal((await run("sync-rules")).exitCode, 0);
  const text = fs.readFileSync(agents, "utf8");
  assert.equal(text.split(BLOCK_START).length, 2, text);
  assert.match(text, /^# Project rules\n- be nice\n\n<!-- BEGIN[^\n]*-->\n\n<!-- source: CLAUDE.md -->\n\n- claude only rule\n\n<!-- END/);
  assert.equal((await run("sync-rules", "--check")).exitCode, 0);
});

test("task rejects an agent the server does not know, also from a recipe", async (t) => {
  const { baseUrl, calls } = await serveV2(t);
  const run = cli(t, baseUrl);
  const bad = await run("task", "--agent", "nonexistent-agent", "x");
  assert.equal(bad.exitCode, 3);
  assert.match(bad.stderr, /Unknown agent "nonexistent-agent"\. Agents: build, plan\./);
  await run("config", "--set", 'recipes.bad={"prompt":"x","agent":"nonexistent-agent"}');
  assert.equal((await run("task", "--recipe", "bad", "hi")).exitCode, 3);
  assert.equal(promptCalls(calls).length, 0);
  assert.equal(records(jsonField((await run("status", "--json")).stdout, "recent")).length, 0, "no job is created");

  const { baseUrl: noList } = await serveV2(t, { agents: null });
  assert.equal((await cli(t, noList)("task", "--agent", "custom", "x")).exitCode, 0, "skipped when the list cannot be read");
});

test("statusline reads the workspace from Claude Code's JSON and sums today's spend", async (t) => {
  const { baseUrl } = await serveV2(t);
  const run = cli(t, baseUrl);
  const other = tmp(t, "ux-statusline");
  assert.match((await run.exec({ input: "" }, "statusline")).stdout, /^OpenCode: idle\n$/);
  assert.equal((await run("task", "--cwd", other, "x")).exitCode, 0);
  await run("config", "--set", "budgets.dailyUSD=2");
  const viaStdin = await run.exec({ input: JSON.stringify({ workspace: { current_dir: other } }) }, "statusline", "--json");
  assert.equal(viaStdin.exitCode, 0, viaStdin.stderr);
  assert.deepEqual(jsonField(viaStdin.stdout), {
    workspace: other, running: 0, stale: 0, today: { jobs: 1, failed: 0, costUSD: 0 }, dailyBudgetUSD: 2, etaMs: null,
  });
  assert.equal((await run.exec({ input: "not json" }, "statusline")).stdout, "OpenCode: idle | today $0.00/$2.00 (1 job)\n");

  assert.equal((await run("task", "x")).exitCode, 0);
  assert.equal((await run.exec({ input: "" }, "statusline")).stdout, "OpenCode: idle | today $0.00/$2.00 (2 jobs)\n");
  await run("config", "--scope", "workspace", "--set", "budgets.dailyUSD=1");
  assert.equal((await run.exec({ input: "" }, "statusline")).stdout, "OpenCode: idle | today $0.00/$1.00 (1 job)\n",
    "a workspace budget is compared with the workspace's own spend");
});
