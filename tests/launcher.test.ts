import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { jsonField } from "./support.ts";
import { resolveExecutable } from "../plugins/opencode/src/lib/process.ts";
import { runCommand } from "./promise-api/process.ts";

const LAUNCHER = path.resolve("plugins/opencode/scripts/run.sh");
const SH = resolveExecutable("sh") ?? "";
const probe = (script: string) => `process.stdout.write(JSON.stringify({ runtime: process.versions.bun ? "bun" : "node", script: "${script}", args: process.argv.slice(2) }))`;

describe("run.sh launcher", { skip: !SH && "sh is not on PATH" }, () => {
  let dir = "";
  let scripts = "";
  let fakeBin = "";
  let pathWithoutBun = "";

  before(() => {
    dir = createTmpDir("opencode-launcher");
    scripts = path.join(dir, "scripts");
    const src = path.join(dir, "src");
    const dist = path.join(dir, "dist");
    for (const folder of [scripts, src, dist]) fs.mkdirSync(folder);
    fs.copyFileSync(LAUNCHER, path.join(scripts, "run.sh"));
    for (const name of ["companion", "hook", "unbuilt"]) {
      const entry = name === "companion" ? "opencode-companion" : name;
      fs.writeFileSync(path.join(src, `${entry}.ts`), probe(`source:${name}`));
      if (name !== "unbuilt") fs.writeFileSync(path.join(dist, `${entry}.mjs`), probe(`dist:${name}`));
    }
    fakeBin = path.join(dir, "fake-bin");
    fs.mkdirSync(fakeBin);
    const hasBun = (entry: string) => ["bun", "bun.exe", "bun.cmd"].some((name) => fs.existsSync(path.join(entry, name)));
    pathWithoutBun = (process.env["PATH"] ?? "").split(path.delimiter).filter((entry) => entry && !hasBun(entry)).join(path.delimiter);
    if (!resolveExecutable("node", { env: { PATH: pathWithoutBun } })) {
      const nodeOnly = path.join(dir, "node-bin");
      fs.mkdirSync(nodeOnly);
      fs.symlinkSync(process.execPath, path.join(nodeOnly, "node"));
      pathWithoutBun = `${nodeOnly}${path.delimiter}${pathWithoutBun}`;
    }
  });
  after(() => cleanupTmpDir(dir));

  function fakeBun(version: string) {
    fs.writeFileSync(path.join(fakeBin, "bun"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\nprintf 'fake-bun %s' "$*"\n`, { mode: 0o755 });
  }

  const launch = (env: Readonly<Record<string, string>>, ...args: string[]) => runCommand(SH, [path.join(scripts, "run.sh"), ...args], {
    env: { OPENCODE_COMPANION_RUNTIME: "", OPENCODE_COMPANION_FROM_SOURCE: "", ...env },
  });

  it("uses node when bun is not on PATH, and passes arguments through", async () => {
    const out = await launch({ PATH: pathWithoutBun }, "status", "a b", "--json");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.deepEqual(JSON.parse(out.stdout), { runtime: "node", script: "dist:companion", args: ["status", "a b", "--json"] });
  });

  it("runs another entry point when the first argument is a .mjs file", async () => {
    const out = await launch({ PATH: pathWithoutBun }, "hook.mjs", "SessionEnd");
    assert.deepEqual(JSON.parse(out.stdout), { runtime: "node", script: "dist:hook", args: ["SessionEnd"] });
  });

  it("runs the TypeScript source when the bundle is missing or OPENCODE_COMPANION_FROM_SOURCE=1", async () => {
    const PATH = pathWithoutBun;
    assert.equal(jsonField((await launch({ PATH }, "unbuilt.mjs")).stdout, "script"), "source:unbuilt");
    assert.equal(jsonField((await launch({ PATH, OPENCODE_COMPANION_FROM_SOURCE: "1" }, "status")).stdout, "script"), "source:companion");
  });

  it("explains how to switch to the release when there is no dist/ and no @opencode/client", async (t) => {
    const plugin = path.join(dir, "unbuilt-plugin");
    for (const folder of ["scripts", "src"]) fs.mkdirSync(path.join(plugin, folder), { recursive: true });
    fs.copyFileSync(LAUNCHER, path.join(plugin, "scripts", "run.sh"));
    fs.writeFileSync(path.join(plugin, "src", "opencode-companion.ts"), probe("source:companion"));
    const run = (env: Readonly<Record<string, string>> = {}) => runCommand(SH, [path.join(plugin, "scripts", "run.sh"), "status"], {
      env: { PATH: pathWithoutBun, OPENCODE_COMPANION_RUNTIME: "", OPENCODE_COMPANION_FROM_SOURCE: "", ...env },
    });
    for (let parent = plugin; parent !== path.dirname(parent); parent = path.dirname(parent)) {
      if (fs.existsSync(path.join(parent, "node_modules", "@opencode", "client"))) return t.skip(`${parent} has @opencode/client`);
    }

    const missing = await run();
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /no compiled files \(dist\/\)/);
    assert.match(missing.stderr, /marketplace add CTroncoso11\/opencode-plugin-cc#release/);
    assert.equal(jsonField((await run({ OPENCODE_COMPANION_FROM_SOURCE: "1" })).stdout, "script"), "source:companion");

    fs.mkdirSync(path.join(plugin, "node_modules", "@opencode", "client"), { recursive: true });
    assert.equal(jsonField((await run()).stdout, "script"), "source:companion");
  });

  it("uses bun 1.4 or later when it is on PATH", async () => {
    fakeBun("1.4.0");
    const out = await launch({ PATH: `${fakeBin}${path.delimiter}${pathWithoutBun}` }, "status");
    assert.match(out.stdout, /^fake-bun .*dist\/opencode-companion\.mjs status$/);
  });

  it("falls back to node for bun older than 1.4, and honors OPENCODE_COMPANION_RUNTIME", async () => {
    fakeBun("1.3.9");
    const PATH = `${fakeBin}${path.delimiter}${pathWithoutBun}`;
    assert.equal(jsonField((await launch({ PATH }, "status")).stdout, "runtime"), "node");
    assert.match((await launch({ PATH, OPENCODE_COMPANION_RUNTIME: "bun" }, "status")).stdout, /^fake-bun /);
    fakeBun("2.0.0");
    assert.equal(jsonField((await launch({ PATH, OPENCODE_COMPANION_RUNTIME: "node" }, "status")).stdout, "runtime"), "node");
  });

  it("fails clearly when neither runtime is usable", async (t) => {
    const shDir = path.dirname(SH);
    if (resolveExecutable("node", { env: { PATH: shDir } })) return t.skip("node sits next to sh");
    const out = await launch({ PATH: `${fakeBin}${path.delimiter}${shDir}`, OPENCODE_COMPANION_RUNTIME: "node" }, "status");
    assert.equal(out.exitCode, 1);
    assert.match(out.stderr, /Node\.js 22\.6 or later, or Bun 1\.4 or later, is required/);
  });
});
