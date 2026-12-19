// scripts/mcp.cmd starts the MCP server on Windows, where sh is usually not on
// PATH. scripts/mcp calls run.sh, which launcher.test.ts covers.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { cleanupTmpDir, createTmpDir } from "./helpers.mjs";
import { resolveExecutable } from "../plugins/opencode/src/lib/process.ts";

const SCRIPTS = path.resolve("plugins/opencode/scripts");
const PROBE = `
const before = new Set(["BUN", "NODE", "SCRIPT", "FLAGS", "MAJOR", "MINOR", "FOUND"]);
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; }).on("end", () => {
  console.log(JSON.stringify({
    runtime: process.versions.bun ? "bun" : "node", from: FROM, input: input.trim(),
    leaked: Object.keys(process.env).filter((name) => before.has(name.toUpperCase())),
  }));
  process.exitCode = 7;
});`;

describe("mcp.cmd launcher", { skip: process.platform !== "win32" && "Windows only" }, () => {
  let dir = "";
  let plugin = "";
  let project = "";
  const bins = { node: "", bun: "", oldBun: "", oldNode: "" };

  const fakeRuntime = (folder: string, name: string, version: string): string => {
    const bin = path.join(dir, folder);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\nif "%~1"=="--version" (echo ${version}) else (echo ran the fake ${name})\r\n`);
    return bin;
  };

  before(() => {
    dir = createTmpDir("opencode-mcp-launcher");
    plugin = path.join(dir, "with space (x86)");
    project = path.join(dir, "project");
    for (const folder of ["scripts", "dist", "src"]) fs.mkdirSync(path.join(plugin, folder), { recursive: true });
    fs.copyFileSync(path.join(SCRIPTS, "mcp.cmd"), path.join(plugin, "scripts", "mcp.cmd"));
    fs.writeFileSync(path.join(plugin, "dist", "mcp-server.mjs"), PROBE.replace("FROM", '"dist"'));
    fs.writeFileSync(path.join(plugin, "src", "mcp-server.ts"), PROBE.replace("FROM", '"source" as string'));
    fs.mkdirSync(project);
    for (const name of ["bun", "node"]) fs.writeFileSync(path.join(project, `${name}.cmd`), "@echo ran a file of the project\r\n");
    bins.node = path.join(dir, "node");
    fs.mkdirSync(bins.node);
    const node = process.versions["bun"] ? resolveExecutable("node") : process.execPath;
    assert.ok(node, "node is on PATH");
    fs.copyFileSync(node, path.join(bins.node, "node.exe"));
    const bun = resolveExecutable("bun");
    if (bun) bins.bun = path.dirname(fs.realpathSync(bun));
    bins.oldBun = fakeRuntime("old-bun", "bun", "1.3.9");
    bins.oldNode = fakeRuntime("old-node", "node", "v22.5.1");
  });
  after(() => cleanupTmpDir(dir));

  function launch(folders: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) {
    const system = process.env["SystemRoot"] ?? "C:\\Windows";
    const run = spawnSync(path.join(system, "System32", "cmd.exe"), ["/d", "/s", "/c", `""${path.join(plugin, "scripts", "mcp.cmd")}""`], {
      cwd: project, encoding: "utf8", input: "first line\n", windowsVerbatimArguments: true,
      env: { SystemRoot: system, TEMP: dir, TMP: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD", PATH: [...folders, path.join(system, "System32")].join(";"), ...extra },
    });
    return { code: run.status, stdout: run.stdout.trim(), stderr: run.stderr.trim() };
  }
  const answer = (runtime: "bun" | "node", from = "dist") => ({ code: 7, stdout: JSON.stringify({ runtime, from, input: "first line", leaked: [] }), stderr: "" });

  it("runs Node.js when there is no Bun, keeps stdin and the exit code, and leaks no variable", () => {
    assert.deepEqual(launch([bins.node]), answer("node"));
  });

  it("prefers Bun, runs without Node.js, and obeys OPENCODE_COMPANION_RUNTIME", (t) => {
    if (!bins.bun) return t.skip("bun is not on PATH");
    assert.deepEqual(launch([bins.node, bins.bun]), answer("bun"));
    assert.deepEqual(launch([bins.bun]), answer("bun"));
    assert.deepEqual(launch([bins.node, bins.bun], { OPENCODE_COMPANION_RUNTIME: "node" }), answer("node"));
  });

  it("skips a Bun that is too old, unless it is forced", () => {
    assert.deepEqual(launch([bins.oldBun, bins.node]), answer("node"));
    assert.equal(launch([bins.oldBun, bins.node], { OPENCODE_COMPANION_RUNTIME: "bun" }).stdout, "ran the fake bun");
  });

  it("says what it needs when no runtime is good enough, and runs no file of the project", () => {
    const needs = (found: string) => ({ code: 1, stdout: "", stderr: `opencode-companion: Node.js 22.6 or later, or Bun 1.4 or later, is required (node: ${found}).` });
    assert.deepEqual(launch([]), needs("not found"));
    assert.deepEqual(launch([bins.oldBun, bins.oldNode]), needs("22.5"));
  });

  it("runs the TypeScript source on request", () => {
    assert.deepEqual(launch([bins.node], { OPENCODE_COMPANION_FROM_SOURCE: "1" }), answer("node", "source"));
  });
});
