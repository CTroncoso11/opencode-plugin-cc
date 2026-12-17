#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CLIENT_PACKAGE = "@opencode/client";
const CHANNELS = ["pinned", "latest"];
const DEFAULT_PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../plugins/opencode");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function pinnedClientVersion(pluginDir) {
  const version = readJson(path.join(pluginDir, "package.json")).dependencies?.[CLIENT_PACKAGE];
  if (!version) throw new Error(`${CLIENT_PACKAGE} is not a dependency of ${pluginDir}.`);
  return version;
}

export function installedClientVersion(pluginDir) {
  for (let dir = path.resolve(pluginDir); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, "node_modules", CLIENT_PACKAGE, "package.json");
    if (fs.existsSync(manifest)) return readJson(manifest).version;
    if (path.dirname(dir) === dir) return null;
  }
}

export function checkClient({ channel, pinned, installed, expected }) {
  if (!CHANNELS.includes(channel)) throw new Error(`Unknown channel "${channel}"; use ${CHANNELS.join(" or ")}.`);
  const want = channel === "pinned" ? pinned : expected;
  const errors = [];
  if (!installed) errors.push(`${CLIENT_PACKAGE} is not installed.`);
  else if (want && installed !== want) errors.push(`${CLIENT_PACKAGE} ${installed} is installed, expected ${want} (${channel}).`);
  const notices = channel === "latest" && installed && installed !== pinned
    ? [`${CLIENT_PACKAGE} latest is ${installed}; the plugin pins ${pinned}.`]
    : [];
  const summary = `${CLIENT_PACKAGE}: channel ${channel}, installed ${installed ?? "none"}, pinned ${pinned}`;
  return { ok: errors.length === 0, errors, notices, summary };
}

function parseCli(argv) {
  const options = { channel: "pinned", expect: null, pluginDir: DEFAULT_PLUGIN_DIR };
  const [command, ...rest] = argv;
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    const value = rest[++index];
    if (value === undefined) throw new Error(`${flag} needs a value.`);
    if (flag === "--channel") options.channel = value;
    else if (flag === "--expect") options.expect = value || null;
    else if (flag === "--plugin-dir") options.pluginDir = path.resolve(value);
    else throw new Error(`Unknown option ${flag}.`);
  }
  if (command !== "check") throw new Error("Usage: opencode-client.mjs check [--channel pinned|latest] [--expect <version>] [--plugin-dir <dir>]");
  return options;
}

export function main(argv, env = process.env, log = console.log) {
  const options = parseCli(argv);
  const result = checkClient({
    channel: options.channel,
    pinned: pinnedClientVersion(options.pluginDir),
    installed: installedClientVersion(options.pluginDir),
    expected: options.expect ?? env.OPENCODE_CLIENT_EXPECT ?? null,
  });
  log(result.summary);
  for (const notice of result.notices) log(`::notice title=OpenCode client::${notice}`);
  for (const error of result.errors) log(`::error title=OpenCode client::${error}`);
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, [`- ${result.summary}`, ...[...result.notices, ...result.errors].map((line) => `  - ${line}`), ""].join("\n"));
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`opencode-client: ${error.message}`);
    process.exitCode = 2;
  }
}
