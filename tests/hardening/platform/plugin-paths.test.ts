import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { entryArgs, entryScript, entryScriptAt, findPluginRoot, isBundled, isBundledAt, pluginRoot } from "../../../plugins/opencode/src/lib/plugin-paths.ts";
import { availableRuntimes, FIXTURES, IS_WINDOWS, parseObject, PLUGIN_ROOT, runScript, stringOf, stringsOf, trickyDir, writeManifest, type RuntimeName } from "./helpers.ts";

const STRIP_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const PATHS_SOURCE = path.join(PLUGIN_ROOT, "src", "lib", "plugin-paths.ts");

interface Probe {
  readonly root: string | undefined;
  readonly bundled: boolean | undefined;
  readonly script: string | undefined;
  readonly nested: string | undefined;
  readonly args: string[] | undefined;
  readonly error: string | undefined;
}

/** Copy plugin-paths.ts to `file` and run it as that file under a runtime. */
async function probeAt(runtime: RuntimeName, file: string): Promise<Probe> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(PATHS_SOURCE, file);
  const result = await runScript(runtime, path.join(FIXTURES, "paths-probe.ts"), [path.dirname(file)]);
  assert.equal(result.exitCode, 0, result.stderr);
  const parsed = parseObject(result.stdout);
  const bundled = parsed["bundled"];
  return {
    root: stringOf(parsed["root"]),
    bundled: typeof bundled === "boolean" ? bundled : undefined,
    script: stringOf(parsed["script"]),
    nested: stringOf(parsed["nested"]),
    args: stringsOf(parsed["args"]),
    error: stringOf(parsed["error"]),
  };
}

describe("plugin paths of this checkout", () => {
  it("finds the plugin folder and runs from source", () => {
    assert.equal(pluginRoot(), PLUGIN_ROOT);
    assert.equal(isBundled(), false);
    assert.equal(entryScript("opencode-companion.mjs"), path.join(PLUGIN_ROOT, "src", "opencode-companion.ts"));
    assert.equal(entryScript("lib/orphan-launcher.mjs"), path.join(PLUGIN_ROOT, "src", "lib", "orphan-launcher.ts"));
  });

  it("starts sources with the type stripping flags under Node only", () => {
    const expected = process.versions.bun === undefined ? STRIP_FLAGS : [];
    assert.deepEqual(entryArgs("opencode-companion.mjs", ["a b", "ü"]), [...expected, path.join(PLUGIN_ROOT, "src", "opencode-companion.ts"), "a b", "ü"]);
  });
});

for (const runtime of availableRuntimes()) {
  describe(`plugin paths of a copied layout with spaces and unicode (${runtime})`, () => {
    it("runs from source in src/lib", async (t) => {
      const root = trickyDir(t, "plugin");
      writeManifest(root);
      const probe = await probeAt(runtime, path.join(root, "src", "lib", "plugin-paths.ts"));
      assert.equal(probe.root, root);
      assert.equal(probe.bundled, false);
      assert.equal(probe.script, path.join(root, "src", "opencode-companion.ts"));
      assert.equal(probe.nested, path.join(root, "src", "lib", "orphan-launcher.ts"));
      const flags = runtime === "node" ? STRIP_FLAGS : [];
      assert.deepEqual(probe.args, [...flags, path.join(root, "src", "opencode-companion.ts"), "a b", "ü"]);
    });

    it("runs from the bundle in dist/chunks and dist/", async (t) => {
      const root = trickyDir(t, "plugin");
      writeManifest(root);
      for (const sub of [["dist", "chunks"], ["dist"]]) {
        const probe = await probeAt(runtime, path.join(root, ...sub, "plugin-paths.ts"));
        assert.equal(probe.root, root);
        assert.equal(probe.bundled, true);
        assert.equal(probe.script, path.join(root, "dist", "opencode-companion.mjs"));
        assert.equal(probe.nested, path.join(root, "dist", "orphan-launcher.mjs"));
        assert.deepEqual(probe.args, [path.join(root, "dist", "opencode-companion.mjs"), "a b", "ü"]);
      }
    });

    it("does not take a folder named like dist for the bundle", async (t) => {
      const root = trickyDir(t, "plugin");
      writeManifest(root);
      assert.equal((await probeAt(runtime, path.join(root, "dist-old", "plugin-paths.ts"))).bundled, false);
    });

    it("fails clearly when no plugin manifest is above it", async (t) => {
      const root = trickyDir(t, "plugin");
      const probe = await probeAt(runtime, path.join(root, "src", "lib", "plugin-paths.ts"));
      assert.match(probe.error ?? "", /No \.claude-plugin[\\/]plugin\.json at or above/);
    });
  });
}

describe("plugin path rules", () => {
  it("findPluginRoot walks up to the manifest and fails at the top", (t) => {
    const root = trickyDir(t, "plugin");
    const deep = path.join(root, "a b", "ü", "c");
    fs.mkdirSync(deep, { recursive: true });
    assert.throws(() => findPluginRoot(deep), /No \.claude-plugin[\\/]plugin\.json at or above/);
    writeManifest(root);
    assert.equal(findPluginRoot(deep), root);
    assert.equal(findPluginRoot(root), root);
  });

  it("isBundledAt is true inside dist and false elsewhere, whatever the folder names", () => {
    const root = path.resolve("/plugins/my plugin ü");
    assert.equal(isBundledAt(root, path.join(root, "dist")), true);
    assert.equal(isBundledAt(root, path.join(root, "dist", "chunks")), true);
    assert.equal(isBundledAt(root, path.join(root, "src", "lib")), false);
    assert.equal(isBundledAt(root, path.join(root, "dist-old")), false);
    assert.equal(isBundledAt(root, root), false);
  });

  it("isBundledAt is false on another drive on Windows", { skip: !IS_WINDOWS && "drives are Windows only" }, () => {
    assert.equal(isBundledAt("C:\\plugin", "D:\\plugin\\dist"), false);
  });

  it("entryScriptAt names the bundle by base name and the source by relative name", () => {
    const root = path.resolve("/plugins/ü x");
    assert.equal(entryScriptAt(root, true, "lib/orphan-launcher.mjs"), path.join(root, "dist", "orphan-launcher.mjs"));
    assert.equal(entryScriptAt(root, false, "lib/orphan-launcher.mjs"), path.join(root, "src", "lib", "orphan-launcher.ts"));
    assert.equal(entryScriptAt(root, false, "opencode-companion.mjs"), path.join(root, "src", "opencode-companion.ts"));
  });

  it("entryArgs leaves out the flags under Bun", (t) => {
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, "bun");
    Object.defineProperty(process.versions, "bun", { value: "1.4.5", configurable: true, enumerable: true });
    t.after(() => {
      if (descriptor) Object.defineProperty(process.versions, "bun", descriptor);
      else Reflect.deleteProperty(process.versions, "bun");
    });
    assert.deepEqual(entryArgs("opencode-companion.mjs", ["x"]), [path.join(PLUGIN_ROOT, "src", "opencode-companion.ts"), "x"]);
  });
});
