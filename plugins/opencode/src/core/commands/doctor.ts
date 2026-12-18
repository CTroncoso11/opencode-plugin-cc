import path from "node:path";
import fs from "node:fs";
import { Console, Effect, Layer, Option } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { missingCapabilities } from "../../lib/capabilities.ts";
import { compareServerVersion, compareVersions, parseVersion, UPDATE_COMMAND, type VersionCompat } from "../../lib/version-check.ts";
import { commandInput } from "../cli.ts";
import { codegraphAdvice } from "../codegraph-advice.ts";
import { DoctorOptions } from "../domain/flags.ts";
import { opencodeVersion } from "../installation.ts";
import { CompanionConfig, CompanionConfigLive } from "../services/CompanionConfig.ts";
import { JobHealerLive } from "../services/JobHealer.ts";
import { OpenCode, OpenCodeLive } from "../services/OpenCode.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { SettingsLive } from "../services/Settings.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { healStuck, stuckJobs } from "./heal.ts";

export type CheckStatus = "PASS" | "WARN" | "FAIL";

/** One check of `doctor`, in this key order. */
export interface Check {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  readonly hint: string | null;
}

/** What `doctor --json` prints, in this key order. */
export interface DoctorReport {
  readonly summary: { readonly failures: number; readonly warnings: number; readonly fix: boolean };
  readonly checks: ReadonlyArray<Check>;
  readonly workspace: string;
  readonly stateRoot: string;
}

const check = (name: string, status: CheckStatus, detail: string, hint: string | null = null): Check => ({ name, status, detail, hint });

const V2_VERSION = /(?:^|\s)v?2\./;

const serverIsOlder = ({ serverVersion, clientVersion }: VersionCompat): boolean => {
  const server = parseVersion(serverVersion);
  const client = parseVersion(clientVersion);
  return server !== null && client !== null && compareVersions(server, client) < 0;
};

const installationChecks = Effect.gen(function* () {
  const binary = yield* (yield* Process).which("opencode");
  const version = Option.isSome(binary) ? yield* opencodeVersion(binary.value) : null;
  return [
    Option.match(binary, {
      onNone: () => check("opencode-binary", "FAIL", "not in PATH", "Install OpenCode V2: https://opencode.ai/v2/docs/cli/"),
      onSome: (found) => check("opencode-binary", "PASS", found),
    }),
    version && V2_VERSION.test(version)
      ? check("opencode-version", "PASS", version)
      : check("opencode-version", "FAIL", version || "could not resolve version", "OpenCode V2 is required."),
    // V2 honors the user's configuration. Never rewrite global permissions.
    check("opencode-permissions", "PASS", "session-scoped headless policy; global config unchanged"),
  ];
});

const serverChecks = Effect.gen(function* () {
  const opencode = yield* OpenCode;
  const serverUrl = Option.getOrElse(yield* opencode.endpoint, () => "(not discovered)");
  const running = yield* opencode.serverRunning;
  const compat = compareServerVersion(Option.getOrNull(yield* opencode.serverVersion({ anyVersion: !running })));
  const checks = [
    running
      ? check("opencode-server", "PASS", `${serverUrl} reachable`)
      : compat.serverVersion
        ? check("opencode-server", "WARN", `OpenCode ${compat.serverVersion} answers, but the plugin needs an OpenCode 2.x server`, "Run an OpenCode 2.x server, or update the plugin.")
        : check("opencode-server", "WARN", `${serverUrl} not reachable`, "Start OpenCode or run: opencode service start"),
  ];
  const update = `Update OpenCode: ${UPDATE_COMMAND}`;
  if (compat.warning) {
    checks.push(check("opencode-client", "WARN", compat.warning, serverIsOlder(compat) ? update : "Update the plugin."));
  } else if (compat.serverVersion) {
    checks.push(check("opencode-client", "PASS", `server ${compat.serverVersion}, bundled client ${compat.clientVersion ?? "unknown"}`));
  }
  const missing = missingCapabilities(compat.serverVersion);
  if (missing.length > 0) {
    const needs = missing.map((info) => `${info.label} (>= ${info.minVersion})`).join("; ");
    checks.push(check("opencode-capabilities", "WARN", `OpenCode ${compat.serverVersion ?? "unknown"} lacks: ${needs}`, update));
  }
  return checks;
});

const pluginDataCheck = (envData: string | undefined): Check =>
  envData && !/opencode/i.test(path.basename(envData))
    ? check("plugin-data-env", "WARN", `CLAUDE_PLUGIN_DATA=${envData} — basename lacks "opencode"`,
      "State will self-derive from script path; env is ignored to avoid cross-plugin leak.")
    : check("plugin-data-env", "PASS", envData ? envData : "(unset — self-derived)");

const stuckJobsCheck = (workspace: string, sessionId: string | undefined, fix: boolean) =>
  Effect.gen(function* () {
    const stuck = yield* stuckJobs(workspace, (job) => !sessionId || job.sessionId === sessionId);
    if (stuck.length === 0) return check("stuck-jobs", "PASS", "none");
    if (!fix) return check("stuck-jobs", "WARN", `${stuck.length} in non-terminal state`, "Run: companion heal  (or companion doctor --fix)");
    const actions = yield* healStuck(workspace, stuck, false);
    return check("stuck-jobs", "PASS", `healed ${actions.length}/${stuck.length}`);
  });

/** The first folder that exists, from `dir` up: the state folder may not exist yet. */
const existingAncestor = (dir: string): string => {
  let probe = dir;
  while (probe && probe !== "/" && !fs.existsSync(probe)) probe = path.dirname(probe);
  return probe;
};

const diskFreeCheck = (stateRoot: string, platform: NodeJS.Platform) =>
  Effect.gen(function* () {
    if (platform === "win32") return check("disk-free", "PASS", "N/A (Windows)");
    const df = yield* (yield* Process).run("df", ["-h", existingAncestor(stateRoot)]);
    const lines = df.stdout.split("\n").filter(Boolean);
    const last = lines.at(-1) ?? "";
    return last && last !== lines[0]
      ? check("disk-free", "PASS", last.split(/\s+/).slice(0, 5).join(" "))
      : check("disk-free", "WARN", "df unavailable");
  });

const renderDoctor = (report: DoctorReport, verbose: boolean, summaryText: string): string => {
  const lines = report.checks.flatMap((c) => [
    `[${c.status}] ${c.name} — ${c.detail}`,
    ...(c.hint && (verbose || c.status !== "PASS") ? [`       ${c.hint}`] : []),
  ]);
  const clean = report.summary.failures + report.summary.warnings === 0;
  return [...lines, `\n${clean ? "OK" : "!! "} ${summaryText}`].join("\n");
};

export const doctor = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, DoctorOptions);
    const fix = options.fix === true;
    const { claudeSessionId, pluginDataEnv, platform } = yield* CompanionConfig;
    const stateRoot = yield* (yield* StateStore).stateRoot(workspace);
    const checks: Check[] = [
      ...yield* installationChecks,
      ...yield* serverChecks,
      pluginDataCheck(pluginDataEnv),
      check("state-dir", "PASS", stateRoot),
      yield* stuckJobsCheck(workspace, claudeSessionId, fix),
      yield* diskFreeCheck(stateRoot, platform),
      yield* codegraphAdvice(workspace).pipe(Effect.map((advice) => check("codegraph", advice.status, advice.detail, advice.hint))),
    ];
    const failures = checks.filter((c) => c.status === "FAIL").length;
    const warnings = checks.filter((c) => c.status === "WARN").length;
    const report: DoctorReport = { summary: { failures, warnings, fix }, checks, workspace, stateRoot };
    const summaryText = failures + warnings === 0
      ? "All good"
      : `${warnings} warnings, ${failures} failures${fix ? "" : " — run with --fix to repair"}`;
    yield* Console.log(options.json ? JSON.stringify(report, null, 2) : renderDoctor(report, options.verbose === true, summaryText));
    return failures > 0 ? EXIT.FAILED : EXIT.OK;
  });

export const layer = Layer.mergeAll(CompanionConfigLive, JobHealerLive, OpenCodeLive, ProcessLive, SettingsLive, StateStoreWithLock, WorkspaceOnGit);
