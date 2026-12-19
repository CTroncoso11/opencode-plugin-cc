// @ts-check
// Produce the release exactly as CI publishes it, then check it. Nothing leaves
// the machine: the publish step runs against a local bare repository.
//
//   node scripts/release-dry-run.mjs [--out <dir>] [--node <path>]... [--skip-build]
//
// <out> defaults to <tmp>/opencode-plugin-cc-release. It must be outside the
// repository, with no node_modules above it, and new, empty or an earlier output.
//
// <out>/tree/                                 contents of the `release` branch (a marketplace)
// <out>/opencode-plugin-cc-v<version>.zip     the same tree, zipped
// <out>/opencode-plugin-cc-v<version>-sourcemaps.zip  the dist/ source maps, a separate asset
// <out>/SHA256SUMS                            checksums of both zips
// <out>/unzipped/                             the zip, extracted; the smoke tests run here
// <out>/remote.git, <out>/clone/              publish rehearsal and a clone of its tag

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { MARKETPLACE_FILE, PLUGIN_PATH, RELEASE_BRANCH, sourceProblems, withPluginSource } from "./marketplace.mjs";
import { startMcpServer } from "./mcp-client.mjs";
import { LICENSES_FILE, listFiles, unlicensedPackages } from "./third-party.mjs";
import { isRecord, syncVersions } from "./version.mjs";
import { createZip, readZip } from "./zip.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const PLUGIN_PREFIX = `${PLUGIN_PATH}/`;
const ROOT_FILES = ["LICENSE", "NOTICE", "README.md", "CHANGELOG.md"];
const COMPANION = "opencode-companion.mjs";
/** The code mode files a release ships in dist/. */
const CODE_MODE_FILES = ["api.mjs", "api.d.ts", "script-runner.mjs"];
const SMOKE_SCRIPT = "code-mode-smoke.mjs";
const SMOKE_SCRIPT_TEXT = `const api = await import(process.env.OPENCODE_API);
const jobs = await api.list();
let missing = "";
try {
  await api.status("no-such-job");
} catch (error) {
  missing = \`\${error.kind} \${error.exitCode}\`;
}
console.log(JSON.stringify({ jobs: jobs.length, missing, args: process.argv.slice(2) }));
`;
/** How the plugin MCP server must start: `mcp` on Linux and macOS, its twin `mcp.cmd` on Windows. Neither needs sh on PATH in Windows. */
const MCP_LAUNCHER = "${CLAUDE_PLUGIN_ROOT}/scripts/mcp";
/** The scripts a release ships, and the ones that must stay executable. */
const SHIPPED_SCRIPTS = ["mcp", "mcp.cmd", "run.sh"];
const EXECUTABLE_SCRIPTS = ["mcp", "run.sh"];
/** The tools the plugin's MCP server lists. */
const MCP_TOOLS = ["task", "wait", "status", "result", "cancel", "apply", "discard", "review", "cost"];
/** Source maps stay out of the release tree and zip; they ship as their own asset. */
const isSourceMap = (/** @type {string} */ file) => file.endsWith(".map");
const SOURCE_MAP_COMMENT = /^\/\/# sourceMappingURL=.*\r?\n?/gm;
/** A bundle without its `//# sourceMappingURL=` comment: the maps are not in the release, so debuggers must not look for them. */
const withoutMapComment = (/** @type {string} */ file, /** @type {Buffer} */ data) =>
  /\.m?js$/.test(file) ? Buffer.from(data.toString("utf8").replace(SOURCE_MAP_COMMENT, "")) : data;
const OUT_MARKER = ".opencode-release-dry-run";
const BUILTINS = new Set(builtinModules);

/** @typedef {import("./zip.mjs").ZipEntry} ZipEntry */
/** @typedef {{ label: string, kind: "node" | "bun", bin: string }} Runtime */
/** @typedef {{ status: number | null, stdout: string, stderr: string, ms: number }} RunResult */
/** @typedef {{ name: string, command: unknown, args: unknown }} McpServerEntry */

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: string }} [options]
 * @returns {RunResult}
 */
function run(command, args, { cwd = ROOT, env = process.env, input = "" } = {}) {
  const start = performance.now();
  const result = spawnSync(command, args, { cwd, env, input, encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`${command} ${args.join(" ")}: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, ms: performance.now() - start };
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: string }} [options]
 * @returns {string} stdout
 */
function runOk(command, args, options) {
  const result = run(command, args, options);
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}:\n${result.stderr || result.stdout}`);
  return result.stdout;
}

/** @param {string} command */
function available(command) {
  return !spawnSync(command, ["--version"], { stdio: "ignore" }).error;
}

/** @param {string} file */
const posix = (file) => file.split(path.sep).join("/");

/** @param {string} file */
function shipped(file) {
  if (!file.startsWith(PLUGIN_PREFIX)) return true;
  const inPlugin = file.slice(PLUGIN_PREFIX.length);
  if (SHIPPED_SCRIPTS.some((name) => inPlugin === `scripts/${name}`)) return true;
  return !/^(?:src|scripts|dist|node_modules)\//.test(inPlugin) && inPlugin !== "package.json" && inPlugin !== "package-lock.json";
}

/**
 * Tracked files as the index holds them (line endings as committed), with the
 * marketplace pointing at the plugin next to it, plus the bundles in dist/
 * without their source maps.
 * @returns {ZipEntry[]}
 */
function releaseEntries() {
  const listing = runOk("git", ["ls-files", "-s", "-z", "--", ".claude-plugin", PLUGIN_PREFIX, ...ROOT_FILES]);
  const staged = listing
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d{6}) ([0-9a-f]+) \d\t(.+)$/.exec(line);
      if (!match?.[1] || !match[2] || !match[3]) throw new Error(`Unexpected git ls-files line: ${line}`);
      return { mode: Number.parseInt(match[1], 8) & 0o777, sha: match[2], name: match[3] };
    })
    .filter((file) => shipped(file.name));

  const blobs = spawnSync("git", ["cat-file", "--batch"], { cwd: ROOT, input: staged.map((file) => file.sha).join("\n") + "\n", maxBuffer: 256 * 1024 * 1024 });
  if (blobs.status !== 0) throw new Error(`git cat-file failed: ${blobs.stderr.toString()}`);
  /** @type {ZipEntry[]} */
  const entries = [];
  let cursor = 0;
  for (const file of staged) {
    const headerEnd = blobs.stdout.indexOf(0x0a, cursor);
    const size = Number(blobs.stdout.toString("utf8", cursor, headerEnd).split(" ")[2]);
    const data = blobs.stdout.subarray(headerEnd + 1, headerEnd + 1 + size);
    if (file.name === MARKETPLACE_FILE) {
      const problems = sourceProblems(data.toString("utf8"));
      if (problems.length > 0) throw new Error(problems.join("\n"));
    }
    entries.push({
      name: file.name, mode: file.mode,
      data: file.name === MARKETPLACE_FILE ? Buffer.from(withPluginSource(data.toString("utf8"), `./${PLUGIN_PATH}`)) : data,
    });
    cursor = headerEnd + 1 + size + 1;
  }

  const dist = path.join(ROOT, PLUGIN_PREFIX, "dist");
  if (!fs.existsSync(dist)) throw new Error(`${dist} is missing. Run "npm run build" first.`);
  for (const name of listFiles(dist).filter((file) => !isSourceMap(file))) {
    entries.push({ name: `${PLUGIN_PREFIX}dist/${name}`, mode: 0o644, data: withoutMapComment(name, fs.readFileSync(path.join(dist, name))) });
  }
  entries.push({ name: ".gitattributes", mode: 0o644, data: Buffer.from("* -text\n") });
  return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * The source maps of dist/, for the separate sourcemaps asset.
 * @returns {ZipEntry[]}
 */
function sourceMapEntries() {
  const dist = path.join(ROOT, PLUGIN_PREFIX, "dist");
  return listFiles(dist)
    .filter(isSourceMap)
    .map((name) => ({ name: `${PLUGIN_PREFIX}dist/${name}`, mode: 0o644, data: fs.readFileSync(path.join(dist, name)) }));
}

/**
 * @param {string} dir
 * @param {ZipEntry[]} entries
 */
function writeTree(dir, entries) {
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entry.data);
    fs.chmodSync(file, entry.mode);
  }
}

/**
 * @param {string} label
 * @param {string} dir
 * @param {ZipEntry[]} entries
 * @param {string[]} [ignore] top-level names to skip, such as ".git"
 */
function assertSameFiles(label, dir, entries, ignore = []) {
  const files = listFiles(dir).filter((file) => !ignore.includes(file.split("/")[0] ?? ""));
  const expected = entries.map((entry) => entry.name);
  if (files.join("\n") !== expected.join("\n")) {
    const missing = expected.filter((name) => !files.includes(name));
    const extra = files.filter((name) => !expected.includes(name));
    throw new Error(`${label} differs from the release tree. Missing: ${missing.join(", ") || "none"}. Extra: ${extra.join(", ") || "none"}.`);
  }
  for (const entry of entries) {
    if (!fs.readFileSync(path.join(dir, entry.name)).equals(entry.data)) throw new Error(`${label}: ${entry.name} differs from the release tree.`);
  }
}

/**
 * @param {string} file
 * @param {string[]} errors
 * @returns {Record<string, unknown> | undefined}
 */
function readRecord(file, errors) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isRecord(data)) return data;
    errors.push(`${file} is not a JSON object.`);
  } catch (error) {
    errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return undefined;
}

/**
 * Hook commands of a plugin, in the order hooks.json lists them.
 * @param {string} pluginDir
 * @param {string[]} errors
 * @returns {string[]}
 */
function hookCommands(pluginDir, errors) {
  const file = path.join(pluginDir, "hooks", "hooks.json");
  if (!fs.existsSync(file)) return [];
  const hooks = readRecord(file, errors)?.hooks;
  if (!isRecord(hooks)) {
    errors.push(`${file} has no "hooks" object.`);
    return [];
  }
  return Object.values(hooks)
    .flatMap((matchers) => (Array.isArray(matchers) ? matchers : []))
    .flatMap((matcher) => (isRecord(matcher) && Array.isArray(matcher.hooks) ? matcher.hooks : []))
    .flatMap((hook) => (isRecord(hook) && hook.type === "command" && typeof hook.command === "string" ? [hook.command] : []));
}

/**
 * The MCP servers a plugin declares: in .mcp.json (with or without the
 * mcpServers wrapper) and in the mcpServers field of plugin.json.
 * @param {string} pluginDir
 * @param {Record<string, unknown>} manifest
 * @param {string[]} errors
 * @returns {McpServerEntry[]}
 */
function mcpServers(pluginDir, manifest, errors) {
  const file = path.join(pluginDir, ".mcp.json");
  const fromFile = fs.existsSync(file) ? readRecord(file, errors) : undefined;
  const fileServers = fromFile && isRecord(fromFile.mcpServers) ? fromFile.mcpServers : fromFile;
  /** @type {unknown[]} */
  const sources = [fileServers, manifest.mcpServers];
  return sources.flatMap((servers) => {
    if (servers === undefined) return [];
    if (!isRecord(servers)) {
      errors.push(`MCP servers ${JSON.stringify(servers)} must be an object of servers (a path or a .mcpb is not checked here).`);
      return [];
    }
    return Object.entries(servers).map(([name, server]) => ({
      name,
      command: isRecord(server) ? server.command : undefined,
      args: isRecord(server) ? server.args : undefined,
    }));
  });
}

/**
 * The stdio MCP server must start through scripts/mcp, with its entry in dist/.
 * @param {string} pluginDir
 * @param {McpServerEntry} server
 * @returns {string | undefined} the problem, if any
 */
function mcpServerProblem(pluginDir, server) {
  if (server.command !== MCP_LAUNCHER) return `MCP server "${server.name}" must start as "${MCP_LAUNCHER}".`;
  if (!fs.existsSync(path.join(pluginDir, "dist", "mcp-server.mjs"))) return `MCP server "${server.name}" needs dist/mcp-server.mjs, which is missing.`;
  return undefined;
}

/**
 * @param {string} pluginDir
 * @param {string[]} errors
 */
function validateBundles(pluginDir, errors) {
  const dist = path.join(pluginDir, "dist");
  for (const name of listFiles(dist).filter((file) => file.endsWith(".mjs"))) {
    const file = path.join(dist, name);
    const code = fs.readFileSync(file, "utf8");
    for (const { fileName: specifier } of ts.preProcessFile(code, true, true).importedFiles) {
      if (specifier.startsWith("node:") || BUILTINS.has(specifier)) continue;
      if (specifier.startsWith(".") && fs.existsSync(path.resolve(path.dirname(file), specifier))) continue;
      errors.push(`dist/${name} imports "${specifier}", which a release without node_modules cannot load.`);
    }
  }
}

/**
 * Check a release tree (or an extracted release) for everything Claude Code and the launcher need.
 * @param {string} dir
 * @param {string} version
 * @returns {string[]} problems found
 */
function validateTree(dir, version) {
  /** @type {string[]} */
  const errors = [];
  for (const file of ROOT_FILES) if (!fs.existsSync(path.join(dir, file))) errors.push(`${file} is missing.`);
  if (listFiles(dir).some((file) => file.split("/").includes("node_modules"))) errors.push("The release contains node_modules.");

  const marketplace = readRecord(path.join(dir, ".claude-plugin", "marketplace.json"), errors);
  if (!marketplace) return errors;
  if (typeof marketplace.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(marketplace.name)) errors.push("marketplace.json: invalid name.");
  if (!isRecord(marketplace.owner) || typeof marketplace.owner.name !== "string") errors.push("marketplace.json: owner.name is required.");
  if (marketplace.version !== version) errors.push(`marketplace.json: version ${JSON.stringify(marketplace.version)} is not ${version}.`);
  const plugins = Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
  if (plugins.length === 0) errors.push("marketplace.json lists no plugins.");

  for (const entry of plugins) {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.source !== "string") {
      errors.push(`marketplace.json: plugin entry ${JSON.stringify(entry)} needs a name and a relative source.`);
      continue;
    }
    const label = `plugin "${entry.name}"`;
    if (!entry.source.startsWith("./") || entry.source.split("/").includes("..")) errors.push(`${label}: source must be "./..." inside the marketplace.`);
    if (entry.version !== undefined) errors.push(`${label}: set the version in plugin.json only; Claude Code ignores the marketplace entry version.`);
    const pluginDir = path.join(dir, entry.source);
    const manifest = readRecord(path.join(pluginDir, ".claude-plugin", "plugin.json"), errors);
    if (!manifest) continue;
    if (manifest.name !== entry.name) errors.push(`${label}: plugin.json name ${JSON.stringify(manifest.name)} differs from the entry name.`);
    if (manifest.version !== version) errors.push(`${label}: plugin.json version ${JSON.stringify(manifest.version)} is not ${version}.`);
    if (manifest.author !== undefined && !(isRecord(manifest.author) && typeof manifest.author.name === "string")) errors.push(`${label}: author.name is required.`);

    if (fs.existsSync(path.join(pluginDir, "package.json"))) errors.push(`${label}: package.json is shipped; the bundles must not need one.`);
    const scripts = fs.existsSync(path.join(pluginDir, "scripts")) ? fs.readdirSync(path.join(pluginDir, "scripts")) : [];
    if (scripts.sort().join() !== SHIPPED_SCRIPTS.join()) errors.push(`${label}: scripts/ must hold only ${SHIPPED_SCRIPTS.join(", ")} (found ${scripts.join(", ")}).`);
    if (fs.existsSync(path.join(pluginDir, "src"))) errors.push(`${label}: src/ is shipped; the launcher must run dist/ only.`);

    const servers = mcpServers(pluginDir, manifest, errors);
    if (servers.length === 0) errors.push(`${label}: declares no MCP server (.mcp.json).`);
    for (const server of servers) {
      const problem = mcpServerProblem(pluginDir, server);
      if (problem) errors.push(`${label}: ${problem}`);
    }

    const commands = hookCommands(pluginDir, errors);
    for (const command of commands) {
      if (!command.includes("${CLAUDE_PLUGIN_ROOT}/scripts/run.sh")) errors.push(`${label}: hook "${command}" does not start through scripts/run.sh.`);
    }
    const texts = listFiles(pluginDir)
      .filter((file) => /\.(?:md|json|sh)$/.test(file))
      .map((file) => fs.readFileSync(path.join(pluginDir, file), "utf8"));
    for (const text of [...texts, ...commands]) {
      for (const match of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) {
        const referenced = (match[1] ?? "").replace(/\.+$/, "");
        if (!fs.existsSync(path.join(pluginDir, referenced))) errors.push(`${label}: \${CLAUDE_PLUGIN_ROOT}/${referenced} does not exist.`);
      }
      for (const match of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/run\.sh\\?"?\s+([\w.-]+)/g)) {
        const entryPoint = match[1]?.endsWith(".mjs") ? match[1] : COMPANION;
        if (!fs.existsSync(path.join(pluginDir, "dist", entryPoint))) errors.push(`${label}: run.sh ${match[1]} needs dist/${entryPoint}, which is missing.`);
      }
    }
    if (fs.existsSync(path.join(pluginDir, "dist"))) {
      for (const name of CODE_MODE_FILES) if (!fs.existsSync(path.join(pluginDir, "dist", name))) errors.push(`${label}: dist/${name} is missing.`);
      validateBundles(pluginDir, errors);
      const maps = listFiles(path.join(pluginDir, "dist")).filter(isSourceMap);
      if (maps.length > 0) errors.push(`${label}: dist/ ships source maps (${maps.join(", ")}); they belong in the sourcemaps asset.`);
    } else errors.push(`${label}: dist/ is missing.`);
  }
  return [...new Set(errors)];
}

/**
 * @param {string} dir
 */
function assertNoNodeModulesAbove(dir) {
  for (let parent = dir; ; parent = path.dirname(parent)) {
    if (fs.existsSync(path.join(parent, "node_modules"))) {
      throw new Error(`${parent} has node_modules, so the smoke test could resolve packages outside the release. Pass --out <dir> in a folder with no node_modules above it.`);
    }
    if (path.dirname(parent) === parent) break;
  }
}

/**
 * @param {string} parent
 * @param {string} child
 */
function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Check `out` before anything is built or deleted.
 * @param {string} out
 */
function prepareOut(out) {
  if (contains(ROOT, out) || contains(out, ROOT)) {
    throw new Error(`--out ${out} must be outside the repository ${ROOT}.`);
  }
  assertNoNodeModulesAbove(out);
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0 && !fs.existsSync(path.join(out, OUT_MARKER))) {
    throw new Error(`--out ${out} is not empty and is not the output of an earlier dry run; choose a new or empty folder.`);
  }
}

/**
 * Run the companion and every hook from `dir` under each runtime, with nothing
 * but the release on disk: no node_modules up the tree, no sources to fall back to.
 * @param {string} dir
 * @param {Runtime[]} runtimes
 */
function smokeTest(dir, runtimes) {
  assertNoNodeModulesAbove(dir);
  const pluginRoot = posix(path.join(dir, "plugins", "opencode"));
  const launcher = `${pluginRoot}/scripts/run.sh`;
  const commands = hookCommands(pluginRoot, []);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-release-smoke-"));
  fs.writeFileSync(path.join(workspace, SMOKE_SCRIPT), SMOKE_SCRIPT_TEXT);
  /** @type {NodeJS.ProcessEnv} */
  const baseEnv = { ...process.env, OPENCODE_COMPANION_DATA: path.join(workspace, "data"), OPENCODE_COMPANION_SESSION_ID: "release-dry-run" };
  for (const name of ["CLAUDE_PLUGIN_DATA", "CLAUDE_PLUGIN_ROOT", "NODE_PATH", "OPENCODE_COMPANION_FROM_SOURCE", "OPENCODE_COMPANION_RUNTIME"]) delete baseEnv[name];
  try {
    for (const runtime of runtimes) {
      /** @type {NodeJS.ProcessEnv} */
      const env = { ...baseEnv, OPENCODE_COMPANION_RUNTIME: runtime.kind, CLAUDE_PLUGIN_ROOT: pluginRoot };
      if (runtime.kind === "node") env.PATH = `${path.dirname(runtime.bin)}${path.delimiter}${process.env.PATH ?? ""}`;
      const checks = [
        { label: "dist/opencode-companion.mjs status --json", command: runtime.bin, args: [`${pluginRoot}/dist/${COMPANION}`, "status", "--json"], json: true },
        { label: "run.sh status --json", command: "sh", args: [launcher, "status", "--json"], json: true },
        { label: "run.sh script (code mode API)", command: "sh", args: [launcher, "script", SMOKE_SCRIPT, "arg"], json: true, expect: { jobs: 0, missing: "not_found 4", args: ["arg"] } },
        ...commands.map((command) => ({ label: `hook: ${command}`, command: "sh", args: ["-c", command], json: false })),
      ];
      for (const check of checks) {
        const result = run(check.command, check.args, { cwd: workspace, env, input: "{}" });
        if (result.status !== 0) throw new Error(`[${runtime.label}] ${check.label} exited ${result.status}:\n${result.stderr}`);
        const output = check.json ? JSON.parse(result.stdout) : undefined;
        if ("expect" in check && JSON.stringify(output) !== JSON.stringify(check.expect)) {
          throw new Error(`[${runtime.label}] ${check.label} printed ${result.stdout.trim()}, not ${JSON.stringify(check.expect)}`);
        }
        console.log(`  ok  [${runtime.label}] ${check.label}  ${result.ms.toFixed(0)} ms`);
      }
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

/**
 * Start each MCP server of the release as Claude Code would (its command and
 * args, with ${CLAUDE_PLUGIN_ROOT} substituted), under each runtime, and
 * call initialize, tools/list and the status tool in an empty workspace.
 * @param {string} dir
 * @param {Runtime[]} runtimes
 */
async function mcpSmokeTest(dir, runtimes) {
  assertNoNodeModulesAbove(dir);
  const pluginRoot = posix(path.join(dir, "plugins", "opencode"));
  const manifest = readRecord(path.join(pluginRoot, ".claude-plugin", "plugin.json"), []) ?? {};
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-release-mcp-"));
  try {
    for (const runtime of runtimes) {
      for (const server of mcpServers(pluginRoot, manifest, [])) {
        const args = (Array.isArray(server.args) ? server.args : []).map((arg) => String(arg).replace("${CLAUDE_PLUGIN_ROOT}", pluginRoot));
        /** @type {NodeJS.ProcessEnv} */
        const env = { ...process.env, CLAUDE_PLUGIN_ROOT: pluginRoot, OPENCODE_COMPANION_RUNTIME: runtime.kind, OPENCODE_COMPANION_DATA: path.join(workspace, "data") };
        for (const name of ["CLAUDE_PLUGIN_DATA", "NODE_PATH", "OPENCODE_COMPANION_FROM_SOURCE"]) delete env[name];
        if (runtime.kind === "node") env.PATH = `${path.dirname(runtime.bin)}${path.delimiter}${process.env.PATH ?? ""}`;
        const start = performance.now();
        const client = startMcpServer(String(server.command).replace("${CLAUDE_PLUGIN_ROOT}", pluginRoot), args, { cwd: workspace, env });
        const label = `[${runtime.label}] MCP server "${server.name}"`;
        try {
          const initialized = await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "release-dry-run", version: "1" } });
          if (!isRecord(initialized.result)) throw new Error(`initialize failed: ${JSON.stringify(initialized.error)}`);
          const listed = await client.request("tools/list");
          const tools = isRecord(listed.result) && Array.isArray(listed.result.tools) ? listed.result.tools : [];
          const names = tools.map((tool) => (isRecord(tool) ? tool.name : undefined));
          if (JSON.stringify(names) !== JSON.stringify(MCP_TOOLS)) throw new Error(`tools/list gave ${JSON.stringify(names)}, not ${JSON.stringify(MCP_TOOLS)}`);
          const status = await client.request("tools/call", { name: "status", arguments: {} });
          const content = isRecord(status.result) ? status.result.structuredContent : undefined;
          if (!isRecord(status.result) || status.result.isError === true || JSON.stringify(content) !== JSON.stringify({ jobs: [] })) {
            throw new Error(`the status tool gave ${JSON.stringify(status)}`);
          }
        } catch (error) {
          throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}\n${client.stderr()}`);
        } finally {
          await client.close();
        }
        console.log(`  ok  ${label}: initialize, tools/list, status  ${(performance.now() - start).toFixed(0)} ms`);
      }
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

/**
 * `claude plugin validate` on the marketplace and the plugin, when the CLI is installed.
 * @param {string} dir
 */
function claudeValidate(dir) {
  if (!available("claude")) {
    console.log("  skip claude plugin validate (claude is not on PATH)");
    return;
  }
  for (const target of [dir, path.join(dir, "plugins", "opencode")]) {
    const result = run("claude", ["plugin", "validate", target]);
    if (result.status !== 0) throw new Error(`claude plugin validate ${target} failed:\n${result.stdout}${result.stderr}`);
    console.log(`  ok  claude plugin validate ${posix(path.relative(dir, target)) || "."}`);
  }
}

/**
 * @param {string[]} nodes
 * @returns {Runtime[]}
 */
function runtimesFor(nodes) {
  /** @type {Runtime[]} */
  const runtimes = nodes.map((bin) => ({ label: `node ${runOk(bin, ["--version"]).trim()}`, kind: "node", bin }));
  if (available("bun")) runtimes.push({ label: `bun ${runOk("bun", ["--version"]).trim()}`, kind: "bun", bin: "bun" });
  else console.warn("bun is not on PATH; the release is smoke-tested with Node only.");
  return runtimes;
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string", default: path.join(os.tmpdir(), "opencode-plugin-cc-release") },
      node: { type: "string", multiple: true, default: [process.execPath] },
      "skip-build": { type: "boolean", default: false },
    },
  });
  const out = path.resolve(values.out);
  prepareOut(out);

  const { version, drift } = syncVersions({ check: true });
  if (drift.length > 0) throw new Error(`Version fields differ from package.json (${version}): ${drift.map((entry) => `${entry.file} ${entry.jsonpath}`).join(", ")}. Run "npm run version:sync".`);
  const dirty = runOk("git", ["status", "--porcelain", "--", ".claude-plugin", PLUGIN_PREFIX, ...ROOT_FILES]).trim();
  if (dirty) console.warn(`Uncommitted changes; the release takes tracked files from the index:\n${dirty}`);
  if (!values["skip-build"]) runOk("bun", ["scripts/build.ts"]);

  const zipName = `opencode-plugin-cc-v${version}.zip`;
  const tag = `opencode--v${version}`;
  const sourceSha = runOk("git", ["rev-parse", "HEAD"]).trim();
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, OUT_MARKER), "");

  console.log(`Release ${version} from ${sourceSha} into ${out}`);
  const unlicensed = unlicensedPackages(path.join(ROOT, PLUGIN_PREFIX, "dist"));
  if (unlicensed.length > 0) throw new Error(`dist/${LICENSES_FILE} does not cover the bundled packages ${unlicensed.join(", ")}.`);
  console.log("  ok  licenses: every package the source maps name is covered");
  const entries = releaseEntries();
  const tree = path.join(out, "tree");
  writeTree(tree, entries);
  const treeErrors = validateTree(tree, version);
  if (treeErrors.length > 0) throw new Error(`The release tree is invalid:\n- ${treeErrors.join("\n- ")}`);
  console.log(`  ok  tree: ${entries.length} files, manifests and references valid`);

  const zip = createZip(entries);
  fs.writeFileSync(path.join(out, zipName), zip);
  const sha256 = crypto.createHash("sha256").update(zip).digest("hex");
  const mapsZipName = `opencode-plugin-cc-v${version}-sourcemaps.zip`;
  const maps = sourceMapEntries();
  if (maps.length === 0) throw new Error("dist/ has no source maps. Run \"npm run build\" first.");
  const mapsZip = createZip(maps);
  fs.writeFileSync(path.join(out, mapsZipName), mapsZip);
  const mapsSha256 = crypto.createHash("sha256").update(mapsZip).digest("hex");
  fs.writeFileSync(path.join(out, "SHA256SUMS"), `${sha256}  ${zipName}\n${mapsSha256}  ${mapsZipName}\n`);
  console.log(`  ok  ${mapsZipName}: ${maps.length} source maps (${(mapsZip.length / 1024).toFixed(1)} KiB)`);
  const unzipped = path.join(out, "unzipped");
  writeTree(unzipped, readZip(zip));
  assertSameFiles("The extracted zip", unzipped, entries);
  if (available("unzip")) runOk("unzip", ["-tq", path.join(out, zipName)]);
  console.log(`  ok  ${zipName} (${(zip.length / 1024).toFixed(1)} KiB) extracts to the release tree`);

  const unzippedErrors = validateTree(unzipped, version);
  if (unzippedErrors.length > 0) throw new Error(`The extracted zip is invalid:\n- ${unzippedErrors.join("\n- ")}`);
  const runtimes = runtimesFor(values.node);
  smokeTest(unzipped, runtimes);
  await mcpSmokeTest(unzipped, runtimes);
  claudeValidate(unzipped);

  const remote = path.join(out, "remote.git");
  runOk("git", ["init", "-q", "--bare", remote]);
  const publish = ["scripts/publish-release.sh", posix(tree), version, sourceSha, posix(remote)];
  console.log(`  ok  publish: ${runOk("sh", publish).trim()}`);
  console.log(`  ok  publish again: ${runOk("sh", publish).trim()}`);
  const clone = path.join(out, "clone");
  runOk("git", ["-c", "core.autocrlf=true", "clone", "-q", "--branch", tag, posix(remote), posix(clone)]);
  assertSameFiles(`A clone of ${tag}`, clone, entries, [".git"]);
  for (const name of EXECUTABLE_SCRIPTS) {
    if (!runOk("git", ["-C", clone, "ls-files", "-s", `${PLUGIN_PREFIX}scripts/${name}`]).startsWith("100755")) throw new Error(`scripts/${name} is not executable in the release commit.`);
  }
  console.log(`  ok  a clone of ${tag} matches the release tree byte for byte`);

  console.log(`
CI would publish:
  branch  ${RELEASE_BRANCH}  one commit holding ${posix(tree)}/ (built from ${sourceSha.slice(0, 12)})
  tag     ${tag}  on that commit
  release source-v${version} (created by release-please), with assets:
          ${zipName}  sha256 ${sha256}
          ${mapsZipName}  sha256 ${mapsSha256}
          SHA256SUMS
Users install it with:
  /plugin marketplace add CTroncoso11/opencode-plugin-cc     (latest release)
  /plugin marketplace add CTroncoso11/opencode-plugin-cc#${tag}   (this release only)`);
}

try {
  await main();
} catch (error) {
  console.error(`release dry run failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
