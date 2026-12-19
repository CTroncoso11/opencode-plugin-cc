import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { type CommandResult } from "../../../plugins/opencode/src/lib/process.ts";
import { runCommand } from "../../promise-api/process.ts";
import { PLUGIN_ROOT, SH, TRICKY_NAME, pathWithout, removeDir } from "./helpers.ts";

const LAUNCHER = path.join(PLUGIN_ROOT, "scripts", "run.sh");
const REPORT_ARGS = `printf 'ARGS'; for a in "$@"; do printf ' [%s]' "$a"; done`;

/** A fake runtime: prints `version` for --version and its arguments for anything else. */
const fakeRuntime = (name: string, version: string, exitCode = 0): string =>
  `#!/bin/sh\nif [ "$1" = "--version" ]; then ${version ? `echo ${version}` : "true"}; exit ${exitCode === 0 ? 0 : 1}; fi\nprintf '${name}'; for a in "$@"; do printf ' [%s]' "$a"; done\n`;

describe("run.sh in a folder with spaces and unicode", { skip: !SH && "sh is not on PATH", concurrency: 8 }, () => {
  let base = "";
  let noRuntimes = "";
  const make = (name: string): string => {
    const dir = path.join(base, name);
    for (const folder of ["scripts", "src", "dist"]) fs.mkdirSync(path.join(dir, folder), { recursive: true });
    fs.copyFileSync(LAUNCHER, path.join(dir, "scripts", "run.sh"));
    return dir;
  };
  const fakeBin = (name: string, files: Readonly<Record<string, string>>): string => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content, { mode: 0o755 });
    return dir;
  };

  before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), `${TRICKY_NAME} launcher `));
    noRuntimes = pathWithout("bun", "node");
  });
  after(() => removeDir(base));

  const withFakes = (...dirs: ReadonlyArray<string>): string => [...dirs, noRuntimes].join(path.delimiter);
  const launch = (root: string, env: Readonly<Record<string, string>>, ...args: string[]): Promise<CommandResult> =>
    runCommand(SH ?? "sh", [path.join(root, "scripts", "run.sh"), ...args], {
      cwd: root,
      env: { OPENCODE_COMPANION_RUNTIME: "", OPENCODE_COMPANION_FROM_SOURCE: "", CDPATH: "", ...env },
    });

  it("passes every argument through unchanged, empty ones included", async () => {
    const root = make("args");
    fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
    const bin = fakeBin("args-bin", { node: fakeRuntime("node", "v22.6.0") });
    const out = await launch(root, { PATH: withFakes(bin) }, "status", "a b", "", "$HOME", '"q"', "日本 ü", "100%", "x;y|z&w");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.match(out.stdout, /^node \[.*\/args\/dist\/opencode-companion\.mjs\] \[status\] \[a b\] \[\] \[\$HOME\] \["q"\] \[日本 ü\] \[100%\] \[x;y\|z&w\]$/);
  });

  it("works with CDPATH set, from another working folder, and through a relative path", async () => {
    const root = make("cdpath");
    fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
    const bin = fakeBin("cdpath-bin", { node: fakeRuntime("node", "v22.6.0") });
    const env = { PATH: withFakes(bin), CDPATH: `${base}${path.delimiter}.` };
    const result = await runCommand(SH ?? "sh", ["scripts/run.sh", "x"], { cwd: root, env: { OPENCODE_COMPANION_RUNTIME: "", OPENCODE_COMPANION_FROM_SOURCE: "", ...env } });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^node \[.*dist\/opencode-companion\.mjs\] \[x\]$/);
    const inside = await runCommand(SH ?? "sh", ["./run.sh", "y"], { cwd: path.join(root, "scripts"), env: { OPENCODE_COMPANION_RUNTIME: "", OPENCODE_COMPANION_FROM_SOURCE: "", ...env } });
    assert.match(inside.stdout, /\[y\]$/);
  });

  it("adds the type stripping flags for sources and none for the bundle", async () => {
    const root = make("flags");
    fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
    const bin = fakeBin("flags-bin", { node: fakeRuntime("node", "v22.6.0") });
    const PATH = withFakes(bin);
    const fromSource = await launch(root, { PATH, OPENCODE_COMPANION_FROM_SOURCE: "1" }, "status");
    assert.match(fromSource.stdout, /^node \[--experimental-strip-types\] \[--disable-warning=ExperimentalWarning\] \[.*src\/opencode-companion\.ts\] \[status\]$/);
    const bundled = await launch(root, { PATH }, "status");
    assert.doesNotMatch(bundled.stdout, /strip-types/);
  });

  it("runs the source when dist/ exists but holds no such entry, without asking for node_modules", async () => {
    const root = make("partial");
    const bin = fakeBin("partial-bin", { node: fakeRuntime("node", "v22.6.0") });
    const out = await launch(root, { PATH: withFakes(bin) }, "status");
    assert.equal(out.exitCode, 0, out.stderr);
    assert.match(out.stdout, /src\/opencode-companion\.ts/);
  });

  it("finds @opencode/client in a folder above the plugin", async () => {
    const root = make("client-above");
    fs.rmSync(path.join(root, "dist"), { recursive: true });
    const bin = fakeBin("client-bin", { node: fakeRuntime("node", "v22.6.0") });
    const blocked = await launch(root, { PATH: withFakes(bin) }, "status");
    assert.equal(blocked.exitCode, 1);
    assert.match(blocked.stderr, /no compiled files/);
    fs.mkdirSync(path.join(base, "node_modules", "@opencode", "client"), { recursive: true });
    const found = await launch(root, { PATH: withFakes(bin) }, "status");
    assert.equal(found.exitCode, 0, found.stderr);
    fs.rmSync(path.join(base, "node_modules"), { recursive: true });
  });

  for (const [version, usable] of [
    ["v22.6.0", true], ["22.6.1", true], ["v22.5.9", false], ["v22.99.0", true], ["v23.0.0", true], ["v24.24.0", true], ["v21.7.3", false], ["v100.0.0", true],
    ["v2.6.0", false], ["garbage", false], ["v22.x.1", false], ["v22.6", true], ["", false],
  ] as const) {
    it(`node ${version || "(prints nothing)"} is ${usable ? "accepted" : "rejected"}`, async () => {
      const root = make(`node-${version || "none"}`);
      fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
      const bin = fakeBin(`node-bin-${version || "none"}`, { node: fakeRuntime("node", version) });
      const out = await launch(root, { PATH: withFakes(bin) }, "status");
      if (usable) {
        assert.equal(out.exitCode, 0, out.stderr);
        assert.match(out.stdout, /^node \[/);
      } else {
        assert.equal(out.exitCode, 1);
        assert.match(out.stderr, /Node\.js 22\.6 or later, or Bun 1\.4 or later, is required/);
      }
    });
  }

  it("reports a missing node as not found", async () => {
    const root = make("no-node");
    fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
    const shDir = path.dirname(SH ?? "");
    const emptyBin = fakeBin("empty-bin", {});
    const probe = await runCommand(SH ?? "sh", ["-c", "command -v node"], { env: { PATH: shDir } });
    if (probe.exitCode === 0) return;
    const out = await launch(root, { PATH: `${emptyBin}${path.delimiter}${shDir}` }, "status");
    assert.equal(out.exitCode, 1);
    assert.match(out.stderr, /\(node: not found\)/);
  });

  for (const [version, usable] of [
    ["1.4.0", true], ["v1.4.1", true], ["1.4.0-rc1", true], ["1.10.2", true], ["2.0.0", true], ["10.0.0", true], ["1.3.99", false], ["0.9.0", false],
    ["garbage", false], ["", false], 
  ] as const) {
    it(`bun ${version || "(prints nothing)"} is ${usable ? "preferred" : "ignored in favour of node"}`, async () => {
      const root = make(`bun-${version || "none"}`);
      fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
      const bin = fakeBin(`bun-bin-${version || "none"}`, { bun: fakeRuntime("bun", version), node: fakeRuntime("node", "v22.6.0") });
      const out = await launch(root, { PATH: withFakes(bin) }, "status");
      assert.equal(out.exitCode, 0, out.stderr);
      assert.match(out.stdout, usable ? /^bun \[/ : /^node \[/);
    });
  }

  it("OPENCODE_COMPANION_RUNTIME=bun runs bun even when its version is old, and =node ignores a good bun", async () => {
    const root = make("forced");
    fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
    const bin = fakeBin("forced-bin", { bun: fakeRuntime("bun", "0.1.0"), node: fakeRuntime("node", "v22.6.0") });
    const PATH = withFakes(bin);
    assert.match((await launch(root, { PATH, OPENCODE_COMPANION_RUNTIME: "bun" }, "x")).stdout, /^bun \[/);
    assert.match((await launch(root, { PATH, OPENCODE_COMPANION_RUNTIME: "node" }, "x")).stdout, /^node \[/);
    assert.match((await launch(root, { PATH, OPENCODE_COMPANION_RUNTIME: "unknown" }, "x")).stdout, /^node \[/, "an unknown value falls back to the version check");
  });

  it("runs bun from a PATH entry with spaces and unicode", async () => {
    const root = make("bun-spaces");
    fs.writeFileSync(path.join(root, "dist", "opencode-companion.mjs"), "");
    const bin = fakeBin("bün bin dir", { bun: fakeRuntime("bun", "1.4.0") });
    const out = await launch(root, { PATH: withFakes(bin) }, "status");
    assert.match(out.stdout, /^bun \[/);
  });

  it("returns the exit code of the entry point, and passes stdout, stderr and stdin through", async () => {
    const root = make("exit-codes");
    const entry = path.join(root, "dist", "opencode-companion.mjs");
    fs.writeFileSync(entry, "");
    const shim = `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v22.6.0; exit 0; fi\nread line\necho "out:$line"; echo "err:$line" >&2; ${REPORT_ARGS} >&2; exit 7\n`;
    const bin = fakeBin("exit-bin", { node: shim });
    const out = await runCommand(SH ?? "sh", [path.join(root, "scripts", "run.sh"), "go"], {
      cwd: root,
      env: { OPENCODE_COMPANION_RUNTIME: "", OPENCODE_COMPANION_FROM_SOURCE: "", PATH: withFakes(bin) },
      input: "hello ü\n",
    });
    assert.equal(out.exitCode, 7);
    assert.match(out.stdout, /out:hello ü/);
    assert.match(out.stderr, /err:hello ü/);
  });

  it("treats an unknown .mjs entry as a missing script", async () => {
    const root = make("unknown-entry");
    const bin = fakeBin("unknown-bin", { node: fakeRuntime("node", "v22.6.0") });
    const out = await launch(root, { PATH: withFakes(bin) }, "nothing.mjs", "arg");
    assert.match(out.stdout, /src\/nothing\.ts\] \[arg\]$/);
  });
});
