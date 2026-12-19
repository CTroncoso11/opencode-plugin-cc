import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import { cleanupTmpDir, createGitRepo, createTmpDir, setupTestEnv } from "./helpers.mjs";
import { field, jsonField, records } from "./support.ts";
import { cli, serveV2, type RecordedCall } from "./v2-fixture.mjs";
import { approvalFor, approvalSessionRules, replaceApprovalRules } from "../plugins/opencode/src/lib/approval-rules.ts";
import {
  chainEntries, keyIdOf, loadSigningKey, signBundle, verifyBundle,
} from "../plugins/opencode/src/lib/audit-chain.ts";
import { canonicalJson, GENESIS_HASH } from "../plugins/opencode/src/lib/audit-log-chain.ts";
import { getConfig, setConfigValue, GLOBAL_SCOPE } from "../plugins/opencode/src/lib/config.ts";
import { enforceTeam, overriddenByTeam, readTeamLayer, teamFilePath } from "../plugins/opencode/src/lib/team-config.ts";
import { AuditBundle } from "../plugins/opencode/src/core/domain/policy.ts";
import type { ApprovalRule } from "../plugins/opencode/src/core/domain/config.ts";

const META = { createdAt: "2026-01-02T03:04:05.000Z", workspace: "/w", since: null, until: null };
const ENTRIES = [
  { ts: "2026-01-01T00:00:00.000Z", jobId: "task-a", outcome: "completed", costUSD: 0.5 },
  { ts: "2026-01-01T01:00:00.000Z", jobId: "task-b", outcome: "failed", costUSD: 0 },
  { ts: "2026-01-01T02:00:00.000Z", jobId: "task-c", outcome: "completed", costUSD: 1.25 },
];

const RULES: ApprovalRule[] = [
  { path: "migrations/**", action: "ask" },
  { path: "infra/**", action: "deny" },
  { path: "migrations/seed/**", action: "allow" },
];
const TEAM_RULES = RULES.filter((rule) => rule.action !== "allow");

describe("approval rules", () => {
  it("turn paths into edit rules in the order of the settings", () => {
    const rules = approvalSessionRules({ rules: RULES });
    assert.deepEqual(rules, [
      { action: "edit", resource: "migrations/*", effect: "ask" },
      { action: "edit", resource: "infra/*", effect: "deny" },
      { action: "edit", resource: "migrations/seed/*", effect: "allow" },
    ]);
  });

  it("decide by the last matching rule", () => {
    const rules = approvalSessionRules({ rules: RULES });
    assert.equal(approvalFor("migrations/001.sql", rules), "ask");
    assert.equal(approvalFor("migrations/deep/002.sql", rules), "ask");
    assert.equal(approvalFor("migrations/seed/a.sql", rules), "allow");
    assert.equal(approvalFor("infra\\main.tf", rules), "deny");
    assert.equal(approvalFor("src/a.ts", rules), null);
  });

  it("leave allow rules out of a run limited by --allow-path", () => {
    assert.deepEqual(approvalSessionRules({ rules: RULES, scoped: true }).map((rule) => rule.effect), ["ask", "deny"]);
  });

  it("reject a path outside the workspace", () => {
    assert.throws(() => approvalSessionRules({ rules: [{ path: "../x/**", action: "deny" }] }), /must not contain/);
  });

  it("replace the rules of an earlier run and keep the session's own", () => {
    const own = { action: "edit", resource: "secrets/*", effect: "deny" } as const;
    const old = approvalSessionRules({ rules: [{ path: "old/**", action: "ask" }] });
    const next = approvalSessionRules({ rules: [{ path: "new/**", action: "ask" }] });
    assert.deepEqual(replaceApprovalRules([own, ...old], old, next), [own, ...next]);
  });
});

describe("audit chain", () => {
  let dir = "";
  beforeEach(() => {
    dir = createTmpDir("policy-key");
    process.env["OPENCODE_COMPANION_DATA"] = dir;
  });
  afterEach(() => cleanupTmpDir(dir));

  it("hashes the same entry the same way whatever its key order", () => {
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] }), "{\"a\":[{\"d\":2}],\"b\":1}");
    assert.deepEqual(chainEntries([{ a: 1, b: 2 }]), chainEntries([{ b: 2, a: 1 }]));
  });

  it("links every entry to the one before it", () => {
    const chain = chainEntries(ENTRIES);
    assert.equal(chain[0]?.prev, GENESIS_HASH);
    assert.equal(chain[1]?.prev, chain[0]?.hash);
    assert.equal(chain[2]?.prev, chain[1]?.hash);
  });

  it("makes the signing key once and reuses it", () => {
    const first = loadSigningKey();
    assert.ok(fs.existsSync(path.join(dir, "audit-signing-key.pem")));
    assert.equal(loadSigningKey().keyId, first.keyId);
    assert.equal(keyIdOf(first.publicPem), first.keyId);
    assert.throws(() => loadSigningKey(path.join(dir, "missing.pem")), /does not exist/);
  });

  it("verifies a signed bundle, and an empty one", () => {
    const key = loadSigningKey();
    const bundle = signBundle(ENTRIES, META, key);
    assert.deepEqual(verifyBundle(bundle), { ok: true, count: 3, head: bundle.head, keyId: key.keyId, pinned: false, problems: [] });
    assert.equal(verifyBundle(bundle, key.publicPem).pinned, true);
    const empty = signBundle([], META, key);
    assert.equal(empty.head, GENESIS_HASH);
    assert.equal(verifyBundle(empty).ok, true);
  });

  const tampered = (change: (bundle: AuditBundle) => AuditBundle): ReadonlyArray<string> =>
    verifyBundle(change(signBundle(ENTRIES, META, loadSigningKey()))).problems;

  it("finds a changed entry", () => {
    const problems = tampered((bundle) => ({
      ...bundle, entries: bundle.entries.map((link, i) => (i === 1 ? { ...link, entry: { ...link.entry, outcome: "completed" } } : link)),
    }));
    assert.deepEqual(problems, ["entry 1 was changed (its hash does not match)"]);
  });

  it("finds a removed entry", () => {
    const problems = tampered((bundle) => ({ ...bundle, entries: bundle.entries.filter((_, i) => i !== 1), count: 2 }));
    assert.ok(problems.some((problem) => /entry 1 has seq 2/.test(problem)));
    assert.ok(problems.some((problem) => /does not follow/.test(problem)));
    assert.ok(problems.some((problem) => /signature is not valid/.test(problem)));
  });

  it("finds a removed last entry and a forged head", () => {
    assert.ok(tampered((bundle) => ({ ...bundle, entries: bundle.entries.slice(0, 2) })).some((p) => /says 3 entries and holds 2/.test(p)));
    const rehashed = tampered((bundle) => {
      const entries = chainEntries(ENTRIES.slice(0, 2));
      return { ...bundle, entries, count: 2, head: entries[1]?.hash ?? "" };
    });
    assert.deepEqual(rehashed, ["the signature is not valid"]);
  });

  it("finds a signature made by another key, and a key the reader did not pin", () => {
    const key = loadSigningKey();
    const other = loadSigningKey(undefined);
    assert.equal(other.keyId, key.keyId);
    const foreignDir = createTmpDir("policy-foreign");
    process.env["OPENCODE_COMPANION_DATA"] = foreignDir;
    const foreign = loadSigningKey();
    process.env["OPENCODE_COMPANION_DATA"] = dir;
    cleanupTmpDir(foreignDir);
    const bundle = signBundle(ENTRIES, META, key);
    assert.match(verifyBundle(bundle, foreign.publicPem).problems.join(), /not by the key you gave/);
    assert.match(verifyBundle({ ...bundle, keyId: foreign.keyId }).problems.join(), /key id does not match/);
    assert.match(verifyBundle({ ...bundle, signature: Buffer.from("x").toString("base64") }).problems.join(), /signature is not valid/);
    assert.match(verifyBundle({ ...bundle, publicKey: "nope" }).problems.join(), /cannot be read/);
  });
});

describe("team file", () => {
  let dir = "";
  let workspace = "";
  const writeTeam = (value: unknown, name = ".opencode/team.json"): void => {
    fs.mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
    fs.writeFileSync(path.join(workspace, name), typeof value === "string" ? value : JSON.stringify(value));
  };

  beforeEach(() => {
    dir = createTmpDir("opencode-policy-team");
    workspace = createTmpDir("policy-team-ws");
    setupTestEnv(dir);
    delete process.env["OPENCODE_COMPANION_DATA"];
  });
  afterEach(() => {
    cleanupTmpDir(dir);
    cleanupTmpDir(workspace);
  });

  it("is absent by default", () => {
    assert.equal(readTeamLayer(workspace), null);
    assert.deepEqual(getConfig(workspace).approvalRules, []);
  });

  it("sets defaults the user may override, and enforces the listed paths", () => {
    writeTeam({
      settings: { budgets: { weeklyUSD: 50, dailyUSD: 10 }, approvalRules: RULES, protectedPaths: ["infra/"] },
      enforce: ["budgets.weeklyUSD", "approvalRules"],
    });
    assert.deepEqual(getConfig(workspace).budgets, { weeklyUSD: 50, dailyUSD: 10 });
    setConfigValue(GLOBAL_SCOPE, "budgets", { weeklyUSD: 500, dailyUSD: 2 });
    setConfigValue(GLOBAL_SCOPE, "protectedPaths", ["mine/"]);
    setConfigValue(workspace, "approvalRules", [{ path: "src/**", action: "deny" }]);
    const config = getConfig(workspace);
    assert.deepEqual(config.budgets, { weeklyUSD: 50, dailyUSD: 2 }, "the team wins weeklyUSD; the user keeps dailyUSD");
    assert.deepEqual(config.protectedPaths, ["mine/"], "not enforced: the user's value replaces the team's");
    assert.deepEqual(config.approvalRules, TEAM_RULES);
    assert.deepEqual(getConfig().approvalRules, [], "without a workspace there is no team layer");
  });

  it("reads the file named by team.configFile", () => {
    writeTeam({ settings: { reportMode: "summary" } }, "config/policy.json");
    assert.equal(getConfig(workspace).reportMode, "full");
    setConfigValue(workspace, "team.configFile", "config/policy.json");
    assert.equal(getConfig(workspace).reportMode, "summary");
    assert.equal(teamFilePath(workspace, "config/policy.json"), path.join(workspace, "config", "policy.json"));
  });

  it("ignores settings a team may not set, and enforce paths without a value", () => {
    writeTeam({
      settings: { notifications: { webhook: "https://example.test" }, billing: { keys: {} }, budgets: { weeklyUSD: 7 } },
      enforce: ["budgets.weeklyUSD", "budgets.perJobUSD"],
    });
    const layer = readTeamLayer(workspace);
    assert.deepEqual(layer?.settings, { budgets: { weeklyUSD: 7 } });
    assert.deepEqual(layer?.enforce, ["budgets.weeklyUSD"]);
    assert.equal(layer?.problems.length, 3);
    assert.deepEqual(getConfig(workspace).notifications, getConfig().notifications);
  });

  it("does not let a team file choose models or providers", () => {
    writeTeam({ settings: { defaultModel: "x/y", routing: {}, crossReview: {}, escalate: {}, gate: {}, budgets: { weeklyUSD: 7 } }, enforce: ["defaultModel", "constructor"] });
    const layer = readTeamLayer(workspace);
    assert.deepEqual(layer?.settings, { budgets: { weeklyUSD: 7 } });
    assert.deepEqual(layer?.enforce, []);
    assert.equal(layer?.problems.length, 7);
  });

  it("drops team approval rules that allow edits", () => {
    writeTeam({ settings: { approvalRules: [{ path: "**", action: "allow" }, { path: "infra/**", action: "deny" }] } });
    const layer = readTeamLayer(workspace);
    assert.deepEqual(layer?.settings, { approvalRules: [{ path: "infra/**", action: "deny" }] });
    assert.match(layer?.problems.join() ?? "", /may not allow edits/);
  });

  it("rereads the file when it changes", () => {
    writeTeam({ settings: { reportMode: "summary" } });
    assert.equal(getConfig(workspace).reportMode, "summary");
    writeTeam({ settings: { reportMode: "full", budgets: { weeklyUSD: 1 } } });
    assert.equal(getConfig(workspace).budgets.weeklyUSD, 1);
  });

  it("reads a broken file as no settings with a problem", () => {
    for (const text of ["{", "[]", "{\"settings\":[]}", "{\"enforce\":\"x\"}"]) {
      writeTeam(text);
      const layer = readTeamLayer(workspace);
      assert.deepEqual([layer?.settings, layer?.enforce, layer?.problems.length], [{}, [], 1], text);
    }
    assert.deepEqual(getConfig(workspace), getConfig());
  });

  it("lists the enforced paths where the user's value differs", () => {
    writeTeam({ settings: { budgets: { weeklyUSD: 50 }, reportMode: "summary" }, enforce: ["budgets.weeklyUSD", "reportMode"] });
    const layer = readTeamLayer(workspace);
    assert.ok(layer);
    assert.deepEqual(overriddenByTeam({ budgets: { weeklyUSD: 9 }, reportMode: "summary" }, layer), ["budgets.weeklyUSD"]);
    assert.deepEqual(enforceTeam({ budgets: { weeklyUSD: 9, dailyUSD: 1 } }, layer), { budgets: { weeklyUSD: 50, dailyUSD: 1 }, reportMode: "summary" });
  });
});

const sessionCalls = (calls: ReadonlyArray<RecordedCall>) =>
  calls.filter((call) => call.method === "PATCH" && call.path.endsWith("/ses_fixture"));
const lastEditRules = (calls: ReadonlyArray<RecordedCall>) =>
  records(field(sessionCalls(calls).at(-1)?.body, "permissions")).filter((rule) => rule["action"] === "edit" && rule["resource"] !== "secrets/*");

describe("policy command and approval hook", () => {
  const writeTeam = (repo: string, value: unknown): void => {
    fs.mkdirSync(path.join(repo, ".opencode"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".opencode", "team.json"), JSON.stringify(value));
  };

  test("a task's session gets the approval rules, in order, before the protected guard", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const run = cli(t, baseUrl);
    const repo = await createGitRepo(t);
    writeTeam(repo, { settings: { approvalRules: RULES }, enforce: ["approvalRules"] });

    const result = await run.exec({ cwd: repo }, "task", "Edit things");
    assert.equal(result.exitCode, 0, result.stderr);
    const rules = lastEditRules(calls).map((rule) => `${rule["resource"]}:${rule["effect"]}`);
    assert.deepEqual(rules.slice(0, 2), ["migrations/*:ask", "infra/*:deny"]);
    assert.ok(!rules.includes("migrations/seed/*:allow"), "a team file cannot allow edits");
    assert.ok(rules.indexOf("migrations/*:deny") > rules.indexOf("infra/*:deny"), "the protected migrations guard comes last");

    const open = await run.exec({ cwd: repo }, "task", "--allow-protected", "--allow-path", "src", "Edit src");
    assert.equal(open.exitCode, 0, open.stderr);
    const scoped = lastEditRules(calls).map((rule) => `${rule["resource"]}:${rule["effect"]}`);
    assert.deepEqual(scoped, ["*:deny", "src:allow", "*/src:allow", "migrations/*:ask", "infra/*:deny"], "allow rules are left out under --allow-path");

    writeTeam(repo, { settings: { approvalRules: [] } });
    const cleared = await run.exec({ cwd: repo }, "task", "--allow-protected", "Edit anything");
    assert.equal(cleared.exitCode, 0, cleared.stderr);
    assert.deepEqual(lastEditRules(calls), [], "an earlier run's approval rules are removed");
  });

  test("a read-only run gets no approval rules", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const run = cli(t, baseUrl);
    const repo = await createGitRepo(t);
    writeTeam(repo, { settings: { approvalRules: RULES } });
    assert.equal((await run.exec({ cwd: repo }, "task", "--agent", "plan", "Look")).exitCode, 0);
    assert.ok(!lastEditRules(calls).some((rule) => rule["resource"] === "migrations/*" && rule["effect"] === "ask"));
  });

  test("show, check, export and verify", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl);
    const repo = await createGitRepo(t);
    assert.match((await run.exec({ cwd: repo }, "policy")).stdout, /Team file: none/);
    writeTeam(repo, { settings: { approvalRules: RULES, budgets: { weeklyUSD: 5 } }, enforce: ["approvalRules"] });
    const shown = await run.exec({ cwd: repo }, "policy", "show");
    assert.match(shown.stdout, /Enforced: approvalRules/);
    assert.match(shown.stdout, /- migrations\/\*\*: ask/);
    assert.equal(records(jsonField((await run.exec({ cwd: repo }, "policy", "show", "--json")).stdout, "approvalRules")).length, 2);

    const checked = await run.exec({ cwd: repo }, "policy", "check", "migrations/1.sql", "infra/a.tf", "src/a.ts");
    assert.equal(checked.stdout.trim(), "migrations/1.sql: ask\ninfra/a.tf: deny\nsrc/a.ts: allow (no rule: the session default applies)\nRules cover the edit permission only; shell edits (sed -i, redirects) are not checked.");
    assert.equal((await run.exec({ cwd: repo }, "policy", "check")).exitCode, 3);
    assert.equal((await run.exec({ cwd: repo }, "policy", "nope")).exitCode, 3);

    assert.equal((await run.exec({ cwd: repo }, "task", "Do it")).exitCode, 0);
    const out = path.join(repo, "audit.json");
    const exported = await run.exec({ cwd: repo }, "policy", "export", "--out", out);
    assert.equal(exported.exitCode, 0, exported.stderr);
    assert.match(exported.stdout, /Wrote [1-9]\d* audit entries/);
    const verified = await run.exec({ cwd: repo }, "policy", "verify", out);
    assert.equal(verified.exitCode, 0, verified.stderr);
    assert.match(verified.stdout, /Audit export is valid/);

    const bundle = Schema.decodeUnknownSync(AuditBundle)(JSON.parse(fs.readFileSync(out, "utf8")));
    const publicKey = path.join(repo, "audit.pub");
    fs.writeFileSync(publicKey, bundle.publicKey);
    assert.doesNotMatch((await run.exec({ cwd: repo }, "policy", "verify", out, "--public-key", publicKey)).stdout, /Give --public-key/);

    fs.writeFileSync(out, JSON.stringify({ ...bundle, entries: bundle.entries.map((link) => ({ ...link, entry: { ...link.entry, costUSD: 99 } })) }));
    const broken = await run.exec({ cwd: repo }, "policy", "verify", out, "--json");
    assert.equal(broken.exitCode, 1);
    assert.equal(jsonField(broken.stdout, "ok"), false);
    assert.equal((await run.exec({ cwd: repo }, "policy", "verify", path.join(repo, "missing.json"))).exitCode, 3);

    const live = await run.exec({ cwd: repo }, "policy", "verify");
    assert.equal(live.exitCode, 0, live.stdout);
    assert.match(live.stdout, /is intact: 1 chained line\(s\)/);
    const [report] = records(jsonField((await run.exec({ cwd: repo }, "policy", "verify", "--all", "--json")).stdout, "logs"));
    const log = String(field(report, "file"));
    fs.writeFileSync(log, fs.readFileSync(log, "utf8").replace('"outcome":"completed"', '"outcome":"failed"'));
    const changed = await run.exec({ cwd: repo }, "policy", "verify");
    assert.equal(changed.exitCode, 1);
    assert.match(changed.stdout, /was changed outside the plugin[\s\S]*line 1 was changed/);
    assert.match((await run.exec({ cwd: repo }, "policy", "export", "--out", out)).stderr, /was changed outside the plugin/);
  });

  test("export filters by day and prints to the output without --out", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl);
    const repo = await createGitRepo(t);
    assert.equal((await run.exec({ cwd: repo }, "task", "Do it")).exitCode, 0);
    const none = await run.exec({ cwd: repo }, "policy", "export", "--until", "2000-01-01");
    assert.equal(none.exitCode, 0, none.stderr);
    assert.equal(jsonField(none.stdout, "count"), 0);
    const all = await run.exec({ cwd: repo }, "policy", "export", "--all", "--since", "2000-01-01");
    assert.equal(jsonField(all.stdout, "workspace"), null);
    assert.ok(Number(jsonField(all.stdout, "count")) >= 1);
    assert.equal((await run.exec({ cwd: repo }, "policy", "export", "--since", "2000-13-45")).exitCode, 3);
    assert.equal((await run.exec({ cwd: repo }, "policy", "export", "--key", path.join(repo, "none.pem"))).exitCode, 3);
  });
});
