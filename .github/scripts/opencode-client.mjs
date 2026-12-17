#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CLIENT_PACKAGE = "@opencode/client";
const CHANNELS = ["pinned", "latest"];
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const PIN = /^([~^=]?)\s*(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;
const DEFAULT_PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../plugins/opencode");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function parseVersion(version) {
  const match = VERSION.exec(String(version).trim());
  return match ? { core: match.slice(1, 4).map(Number), prerelease: match[4] ?? "" } : null;
}

export function parsePin(spec) {
  const match = PIN.exec(String(spec).trim());
  if (!match) throw new Error(`Unsupported ${CLIENT_PACKAGE} pin "${spec}"; use an exact version, ^x.y.z or ~x.y.z.`);
  return { operator: match[1] === "=" ? "" : match[1], version: match[2].replace(/^v/, "") };
}

export function satisfiesPin(installed, spec) {
  const { operator, version } = parsePin(spec);
  const have = parseVersion(installed);
  const base = parseVersion(version);
  if (!have) return false;
  if (!operator || have.prerelease) return have.core.join(".") === base.core.join(".") && have.prerelease === base.prerelease;
  const [major, minor, patch] = have.core;
  const [baseMajor, baseMinor, basePatch] = base.core;
  const fixed = operator === "~" ? 2 : baseMajor > 0 ? 1 : baseMinor > 0 ? 2 : 3;
  if (have.core.slice(0, fixed).join(".") !== base.core.slice(0, fixed).join(".")) return false;
  return major !== baseMajor ? major > baseMajor : minor !== baseMinor ? minor > baseMinor : patch >= basePatch;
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
  const pin = parsePin(pinned);
  if (channel === "latest" && !expected) throw new Error("The latest channel needs the expected version: pass --expect <version> or set OPENCODE_CLIENT_EXPECT.");
  const matches = channel === "pinned" ? satisfiesPin(installed, pinned) : installed === expected;
  const errors = [];
  if (!installed) errors.push(`${CLIENT_PACKAGE} is not installed.`);
  else if (!matches) errors.push(`${CLIENT_PACKAGE} ${installed} is installed, expected ${channel === "pinned" ? pinned : expected} (${channel}).`);
  const notices = channel === "latest" && installed && installed !== pin.version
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

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`opencode-client: ${error.message}`);
    process.exitCode = 2;
  }
}
