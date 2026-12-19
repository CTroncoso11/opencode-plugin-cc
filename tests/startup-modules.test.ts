// What a cold `status`, `setup`, `statusline` and Stop hook load. Every module
// costs start-up time, so a new one must be added to a list here on purpose.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveExecutable, runCommand } from "../plugins/opencode/src/lib/process.ts";
import { cleanupTmpDir, createTmpDir, entryPoint } from "./helpers.mjs";
import { jsonField, records } from "./support.ts";
import { cli, serveV2 } from "./v2-fixture.mjs";

const PLUGIN = path.resolve("plugins/opencode");
const SRC = path.join(PLUGIN, "src");
const DIST = path.join(PLUGIN, "dist");
const FROM_SOURCE = process.env["OPENCODE_COMPANION_FROM_SOURCE"] === "1";
/** Only Node reports the scripts a process loaded (NODE_V8_COVERAGE). */
const NODE = process.versions.bun ? resolveExecutable("node") : process.execPath;

/** The bundled commands load about 300 KiB; all of `effect` in one chunk made it 680 KiB. */
const MAX_BUNDLE_BYTES = 400 * 1024;

const HOOK_MODULES = [
  "lib/errors.ts", "lib/file-lock.ts", "lib/fs.ts", "lib/git.ts", "lib/inbox.ts", "lib/job-control.ts", "lib/jobs.ts", "lib/json.ts",
  "lib/plugin-paths.ts", "lib/process.ts", "lib/state.ts", "lib/win-processes.ts", "lib/workspace.ts",
  // Loaded on the first git or process call of the facades in lib/process.ts, git.ts, git-state.ts and workspace.ts.
  "core/errors.ts", "core/git.ts", "core/lib-facades.ts", "core/promise.ts", "core/services/Git.ts", "core/services/Process.ts", "core/services/Workspace.ts", "lib/run-signal.ts",
];

const COMMAND_MODULES = [
  ...HOOK_MODULES,
  "opencode-companion.ts",
  "core/cli.ts", "core/errors.ts", "core/fs.ts", "core/main.ts", "core/runtime.ts",
  "core/domain/decode.ts", "core/domain/flags.ts", "core/domain/inbox.ts", "core/domain/job.ts", "core/domain/limits.ts", "core/domain/options.ts",
  "core/domain/progress.ts", "core/domain/usage.ts", "core/domain/verify.ts", "core/domain/worktree.ts",
  "core/services/FileLock.ts", "core/services/Git.ts", "core/services/StateStore.ts", "core/services/Workspace.ts",
  "lib/args.ts", "lib/attachments.ts", "lib/attempts.ts", "lib/command-name.ts", "lib/commands.ts",
  "lib/log-rotation.ts", "lib/opencode-server.ts", "lib/queue.ts", "lib/session-events.ts", "lib/usage.ts",
];

const SERVER_COMMAND_MODULES = [
  ...COMMAND_MODULES,
  "core/promise.ts", "core/domain/models.ts", "core/domain/report.ts", "core/services/CompanionConfig.ts", "core/services/OpenCode.ts",
  "lib/claude-session.ts", "lib/progress-text.ts", "lib/render.ts",
];

interface Startup {
  readonly entry: string;
  readonly args: ReadonlyArray<string>;
  readonly modules: ReadonlyArray<string>;
}

const STARTUPS: Readonly<Record<string, Startup>> = {
  status: {
    entry: "opencode-companion.mjs",
    args: ["status", "--json"],
    modules: [...SERVER_COMMAND_MODULES, "core/commands/status.ts", "core/domain/job-view.ts", "core/job-lookup.ts", "core/services/JobHealer.ts", "lib/job-filters.ts", "lib/job-labels.ts"],
  },
  setup: {
    entry: "opencode-companion.mjs",
    args: ["setup", "--json"],
    modules: [...SERVER_COMMAND_MODULES, "core/commands/setup.ts", "core/installation.ts", "core/services/Process.ts", "core/services/ReviewGate.ts", "lib/version-check.ts"],
  },
  statusline: {
    entry: "opencode-companion.mjs",
    args: ["statusline", "--json"],
    modules: [
      ...COMMAND_MODULES, "core/commands/statusline.ts", "core/domain/audit.ts", "core/domain/config.ts", "core/domain/control.ts", "core/services/AuditLog.ts",
      "core/services/Process.ts", "core/services/Settings.ts", "core/time.ts", "lib/audit.ts", "lib/audit-log-chain.ts", "lib/config.ts", "lib/local-day.ts", "lib/team-config.ts",
    ],
  },
  "Stop hook": { entry: "stop-review-gate-hook.mjs", args: [], modules: [...HOOK_MODULES, "stop-review-gate-hook.ts", "lib/hook-input.ts"] },
};

const inside = (folder: string, file: string): boolean => !path.relative(folder, file).startsWith("..") && !path.isAbsolute(path.relative(folder, file));

/** The plugin files one process loaded, from the V8 coverage it wrote; its child processes are left out. */
async function loadedFiles(t: TestContext, { entry, args }: Startup): Promise<string[]> {
  assert.ok(NODE);
  const script = entryPoint(entry);
  const coverage = createTmpDir("opencode-startup");
  t.after(() => cleanupTmpDir(coverage));
  const run = cli(t, (await serveV2(t)).baseUrl);
  const flags = FROM_SOURCE ? ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"] : [];
  const result = await runCommand(NODE, [...flags, script, ...args], { cwd: run.dataDir, env: { ...run.env, NODE_V8_COVERAGE: coverage }, input: "{}" });
  assert.equal(result.exitCode, 0, result.stderr);
  const reports = fs.readdirSync(coverage).map((name) => records(jsonField(fs.readFileSync(path.join(coverage, name), "utf8"), "result"))
    .flatMap(({ url }) => (typeof url === "string" && url.startsWith("file:") ? [fileURLToPath(url)] : []))
    .filter((file) => inside(PLUGIN, file)));
  const own = reports.find((files) => files.includes(script));
  assert.ok(own, `no coverage report of ${script}`);
  return own;
}

/** The sources a loaded file holds: itself, or what its source map lists. */
function sourcesOf(file: string): string[] {
  if (!inside(DIST, file)) return [file];
  const sources = jsonField(fs.readFileSync(`${file}.map`, "utf8"), "sources");
  assert.ok(Array.isArray(sources));
  return sources.map((source) => path.resolve(path.dirname(file), String(source)));
}

const moduleName = (file: string): string => path.relative(SRC, file).replaceAll("\\", "/");

for (const [name, startup] of Object.entries(STARTUPS)) {
  test(`a cold ${name} loads only its own modules`, { skip: !NODE && "node is not on PATH" }, async (t) => {
    const files = await loadedFiles(t, startup);
    const modules = files.flatMap(sourcesOf).filter((file) => inside(SRC, file)).map(moduleName);
    assert.ok(modules.includes(startup.entry.replace(".mjs", ".ts")));
    assert.deepEqual(modules.filter((file) => !startup.modules.includes(file)).sort(), [], `${name} loads modules that are not in its list`);
    if (FROM_SOURCE) return;
    const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    assert.ok(bytes < MAX_BUNDLE_BYTES, `${name} loads ${bytes} bytes of bundles`);
  });
}

test("no start-up list names an extension pack", () => {
  const packs = Object.values(STARTUPS).flatMap(({ modules }) => modules.filter((file) => /^lib\/(?:job-hooks|report-sections)\b|^lib\/extensions\.ts$/.test(file)));
  assert.deepEqual(packs, []);
});

test("no module loads all of effect with a dynamic or namespace import", () => {
  const whole = /\bimport\(\s*["']effect["']\s*\)|\bimport\s+\*\s+as\s+\w+\s+from\s+["']effect["']/;
  const offenders = fs.readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && whole.test(fs.readFileSync(path.join(SRC, file), "utf8")));
  assert.deepEqual(offenders, []);
});
