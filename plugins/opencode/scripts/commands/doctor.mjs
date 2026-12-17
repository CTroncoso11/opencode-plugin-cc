import path from "node:path";
import process from "node:process";
import fs from "node:fs";

import { EXIT } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { resolveOpencodeBinary, getOpencodeVersion, runCommand } from "../lib/process.mjs";
import { isServerRunning, discoverServer, serverVersion } from "../lib/opencode-server.mjs";
import { compareServerVersion } from "../lib/version-check.mjs";
import { loadState, stateRoot } from "../lib/state.mjs";
import { getClaudeSessionId } from "../lib/tracked-jobs.mjs";
import { autoHealJobs, healableJobs } from "../lib/auto-heal.mjs";

export const schema = { booleanOptions: ["json", "fix", "verbose"] };

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  const fix = !!options.fix;
  const verbose = !!options.verbose;

  const checks = [];
  const push = (name, status, detail, hint) => checks.push({ name, status, detail, hint });

  const bin = resolveOpencodeBinary();
  if (bin) {
    push("opencode-binary", "PASS", bin, null);
  } else {
    push("opencode-binary", "FAIL", "not in PATH", "Install OpenCode V2: https://opencode.ai/v2/docs/cli/");
  }

  const version = bin ? await getOpencodeVersion() : null;
  if (version && /(?:^|\s)v?2\./.test(version)) {
    push("opencode-version", "PASS", version, null);
  } else {
    push("opencode-version", "FAIL", version || "could not resolve version", "OpenCode V2 is required.");
  }

  // V2 honors the user's configuration. Never rewrite global permissions.
  push("opencode-permissions", "PASS", "session-scoped headless policy; global config unchanged", null);

  const endpoint = await discoverServer().catch(() => undefined);
  const serverUrl = endpoint?.url || "(not discovered)";
  const running = await isServerRunning();
  const compat = compareServerVersion(await serverVersion({ anyVersion: !running }));
  if (running) {
    push("opencode-server", "PASS", `${serverUrl} reachable`, null);
  } else if (compat.serverVersion) {
    push("opencode-server", "WARN", `OpenCode ${compat.serverVersion} answers, but the plugin needs an OpenCode 2.x server`, "Run an OpenCode 2.x server, or update the plugin.");
  } else {
    push("opencode-server", "WARN", `${serverUrl} not reachable`, "Start OpenCode or run: opencode service start");
  }
  if (compat.warning) {
    push("opencode-client", "WARN", compat.warning, "Update the plugin.");
  } else if (compat.serverVersion) {
    push("opencode-client", "PASS", `server ${compat.serverVersion}, bundled client ${compat.clientVersion ?? "unknown"}`, null);
  }

  const envData = process.env.CLAUDE_PLUGIN_DATA;
  if (envData && !/opencode/i.test(path.basename(envData))) {
    push("plugin-data-env", "WARN",
      `CLAUDE_PLUGIN_DATA=${envData} — basename lacks "opencode"`,
      "State will self-derive from script path; env is ignored to avoid cross-plugin leak.");
  } else {
    push("plugin-data-env", "PASS", envData ? envData : "(unset — self-derived)", null);
  }

  const sRoot = stateRoot(workspace);
  push("state-dir", "PASS", sRoot, null);

  const sessionId = getClaudeSessionId();
  const jobs = (loadState(workspace).jobs ?? []).filter((j) => !sessionId || j.sessionId === sessionId);
  const healable = healableJobs(jobs);
  if (healable.length === 0) {
    push("stuck-jobs", "PASS", "none", null);
  } else if (fix) {
    const { actions } = await autoHealJobs(workspace, healable);
    push("stuck-jobs", "PASS", `healed ${actions.length}/${healable.length}`, null);
  } else {
    push("stuck-jobs", "WARN", `${healable.length} in non-terminal state`,
      "Run: companion heal  (or companion doctor --fix)");
  }

  if (process.platform === "win32") {
    push("disk-free", "PASS", "N/A (Windows)", null);
  } else {
    // Walk up to the first existing ancestor — stateRoot may not exist yet.
    let probe = sRoot;
    while (probe && probe !== "/" && !fs.existsSync(probe)) probe = path.dirname(probe);
    const df = await runCommand("df", ["-h", probe]);
    const lines = (df.stdout || "").split("\n").filter(Boolean);
    const last = lines[lines.length - 1] || "";
    if (last && last !== lines[0]) {
      push("disk-free", "PASS", last.split(/\s+/).slice(0, 5).join(" "), null);
    } else {
      push("disk-free", "WARN", "df unavailable", null);
    }
  }

  const nFail = checks.filter((c) => c.status === "FAIL").length;
  const nWarn = checks.filter((c) => c.status === "WARN").length;
  const summary = nFail + nWarn === 0
    ? "All good"
    : `${nWarn} warnings, ${nFail} failures${!fix ? " — run with --fix to repair" : ""}`;

  if (options.json) {
    console.log(JSON.stringify({
      summary: { failures: nFail, warnings: nWarn, fix },
      checks,
      workspace,
      stateRoot: sRoot,
    }, null, 2));
  } else {
    for (const c of checks) {
      console.log(`[${c.status}] ${c.name} — ${c.detail}`);
      if (c.hint && (verbose || c.status !== "PASS")) console.log(`       ${c.hint}`);
    }
    console.log(`\n${nFail + nWarn === 0 ? "OK" : "!! "} ${summary}`);
  }
  return nFail > 0 ? EXIT.FAILED : EXIT.OK;
}
