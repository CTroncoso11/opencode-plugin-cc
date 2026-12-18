import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Option } from "effect";
import { doctor } from "../../plugins/opencode/src/core/commands/doctor.ts";
import { bundledClientVersion } from "../../plugins/opencode/src/lib/version-check.ts";
import { field, keysOf, records } from "../support.ts";
import { job, makeWorld, run, WORKSPACE, type World } from "./fakes.ts";

const CLIENT = bundledClientVersion() ?? "2.6.3";
const STATE_ROOT = `${WORKSPACE}/.state`;
const healthy: World = {
  opencodeBinary: "/bin/opencode",
  version: Effect.succeed({ stdout: "opencode 2.6.3\n", stderr: "", exitCode: 0 }),
  serverRunning: Effect.succeed(true),
  endpoint: "http://127.0.0.1:4096",
  serverVersion: () => Effect.succeed(Option.some(CLIENT)),
  platform: "win32",
};

const parse = (stdout: ReadonlyArray<string>): unknown => JSON.parse(stdout.join("\n"));
const checkOf = (report: unknown, name: string) => records(field(report, "checks")).find((check) => check["name"] === name);

test("doctor passes every check of a working installation, in this order and shape", async () => {
  const { layer } = makeWorld(healthy);
  const out = await run(doctor(["--json"]), layer);
  assert.equal(out.value, 0);
  const report = parse(out.stdout);
  assert.deepEqual(keysOf(report), ["summary", "checks", "workspace", "stateRoot"]);
  assert.deepEqual(field(report, "summary"), { failures: 0, warnings: 0, fix: false });
  assert.deepEqual(records(field(report, "checks")).map((check) => [check["name"], check["status"]]), [
    ["opencode-binary", "PASS"], ["opencode-version", "PASS"], ["opencode-permissions", "PASS"], ["opencode-server", "PASS"],
    ["opencode-client", "PASS"], ["plugin-data-env", "PASS"], ["state-dir", "PASS"], ["stuck-jobs", "PASS"], ["disk-free", "PASS"], ["codegraph", "PASS"],
  ]);
  assert.deepEqual(checkOf(report, "opencode-server"), { name: "opencode-server", status: "PASS", detail: "http://127.0.0.1:4096 reachable", hint: null });
  assert.equal(checkOf(report, "opencode-client")?.["detail"], `server ${CLIENT}, bundled client ${CLIENT}`);
  assert.equal(checkOf(report, "state-dir")?.["detail"], STATE_ROOT);
  assert.equal(checkOf(report, "disk-free")?.["detail"], "N/A (Windows)");
  assert.equal(field(report, "stateRoot"), STATE_ROOT);
});

test("doctor fails without OpenCode and prints each problem with its hint", async () => {
  const { layer } = makeWorld({ platform: "win32", pluginDataEnv: "/data/other-plugin" });
  const out = await run(doctor([]), layer);
  assert.equal(out.value, 1);
  assert.equal(out.stdout.join("\n"), [
    "[FAIL] opencode-binary — not in PATH",
    "       Install OpenCode V2: https://opencode.ai/v2/docs/cli/",
    "[FAIL] opencode-version — could not resolve version",
    "       OpenCode V2 is required.",
    "[PASS] opencode-permissions — session-scoped headless policy; global config unchanged",
    "[WARN] opencode-server — (not discovered) not reachable",
    "       Start OpenCode or run: opencode service start",
    "[WARN] plugin-data-env — CLAUDE_PLUGIN_DATA=/data/other-plugin — basename lacks \"opencode\"",
    "       State will self-derive from script path; env is ignored to avoid cross-plugin leak.",
    `[PASS] state-dir — ${STATE_ROOT}`,
    "[PASS] stuck-jobs — none",
    "[PASS] disk-free — N/A (Windows)",
    "[PASS] codegraph — not installed (optional)",
    "\n!!  2 warnings, 2 failures — run with --fix to repair",
  ].join("\n"));
});

test("doctor names a server of another major version and warns about the client", async () => {
  const { layer } = makeWorld({ ...healthy, serverRunning: Effect.succeed(false), serverVersion: (anyVersion) => Effect.succeed(anyVersion ? Option.some("9.0.0") : Option.none()) });
  const report = parse((await run(doctor(["--json"]), layer)).stdout);
  assert.match(String(checkOf(report, "opencode-server")?.["detail"]), /OpenCode 9\.0\.0 answers/);
  assert.equal(checkOf(report, "opencode-client")?.["status"], "WARN");
});

test("doctor warns about stuck jobs of this session and heals them with --fix", async () => {
  const world: World = {
    ...healthy,
    claudeSessionId: "claude-1",
    states: { [WORKSPACE]: { jobs: [job({ id: "task-a", sessionId: "claude-1" }), job({ id: "task-b" }), job({ id: "task-c", sessionId: "claude-1" })] } },
    stuckJobIds: ["task-a", "task-b", "task-c"],
    healAction: (id) => (id === "task-a" ? { id, action: "healed-completed", details: undefined } : undefined),
  };
  const warned = makeWorld(world);
  const before = parse((await run(doctor(["--json"]), warned.layer)).stdout);
  assert.deepEqual(checkOf(before, "stuck-jobs"), {
    name: "stuck-jobs", status: "WARN", detail: "2 in non-terminal state", hint: "Run: companion heal  (or companion doctor --fix)",
  });
  assert.deepEqual(warned.recorder.healRequests, []);

  const fixed = makeWorld(world);
  const after = parse((await run(doctor(["--json", "--fix"]), fixed.layer)).stdout);
  assert.equal(checkOf(after, "stuck-jobs")?.["detail"], "healed 1/2");
  assert.deepEqual(fixed.recorder.healRequests, [{ workspace: WORKSPACE, jobIds: ["task-a", "task-c"], dryRun: false }]);
  assert.deepEqual(field(after, "summary"), { failures: 0, warnings: 0, fix: true });
});

test("doctor reads the free disk space with df outside Windows", async () => {
  const df = "Filesystem Size Used Avail Use% Mounted on\n/dev/sda1 100G 40G 60G 40% /\n";
  const { layer, recorder } = makeWorld({ ...healthy, platform: "linux", run: () => Effect.succeed({ stdout: df, stderr: "", exitCode: 0 }) });
  const report = parse((await run(doctor(["--json"]), layer)).stdout);
  assert.equal(checkOf(report, "disk-free")?.["detail"], "/dev/sda1 100G 40G 60G 40%");
  assert.equal(recorder.processRuns.at(-1)?.command, "df");

  const missing = makeWorld({ ...healthy, platform: "linux", run: () => Effect.succeed({ stdout: "", stderr: "df: not found", exitCode: 1 }) });
  const without = parse((await run(doctor(["--json"]), missing.layer)).stdout);
  assert.deepEqual(checkOf(without, "disk-free"), { name: "disk-free", status: "WARN", detail: "df unavailable", hint: null });
});
