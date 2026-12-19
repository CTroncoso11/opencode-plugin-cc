import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { sourceProblems, withPluginSource, writeLocalMarketplace } from "../scripts/marketplace.mjs";
import { parseJsonPath, syncVersions, versionTargets } from "../scripts/version.mjs";
import { createZip, readZip } from "../scripts/zip.mjs";

test("parseJsonPath reads the release-please JSONPath subset", () => {
  assert.deepEqual(parseJsonPath("$.version"), ["version"]);
  assert.deepEqual(parseJsonPath("$.packages['plugins/opencode'].version"), ["packages", "plugins/opencode", "version"]);
  assert.deepEqual(parseJsonPath(`$.packages[""].version`), ["packages", "", "version"]);
  assert.deepEqual(parseJsonPath("$.plugins[0].version"), ["plugins", 0, "version"]);
  assert.throws(() => parseJsonPath("version"), /must start with/);
  assert.throws(() => parseJsonPath("$..version"), /Unsupported JSONPath/);
});

test("the repository's version fields all match package.json", () => {
  const { drift } = syncVersions({ check: true });
  assert.deepEqual(drift, []);
  assert.ok(versionTargets().some((target) => target.file === "plugins/opencode/.claude-plugin/plugin.json"));
});

test("syncVersions reports drift in check mode and fixes it otherwise, keeping the file format", (t) => {
  const root = createTmpDir("opencode-version");
  t.after(() => cleanupTmpDir(root));
  /** @param {string} file @param {unknown} data @param {string} eol */
  const write = (file, data, eol = "\n") => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), JSON.stringify(data, null, 2).replaceAll("\n", eol) + eol);
  };
  write("package.json", { name: "root", version: "1.2.3" });
  write("package-lock.json", { version: "1.2.3", packages: { "": { version: "1.2.3" } } });
  write(".release-please-manifest.json", { ".": "1.2.3" });
  write("plugin/plugin.json", { name: "p", version: "1.0.0", plugins: [{ version: "1.0.0" }] }, "\r\n");
  write("release-please-config.json", {
    packages: {
      ".": {
        "extra-files": [
          { type: "json", path: "plugin/plugin.json", jsonpath: "$.version" },
          { type: "json", path: "plugin/plugin.json", jsonpath: "$.plugins[0].version" },
        ],
      },
    },
  });

  const checked = syncVersions({ root, check: true });
  assert.deepEqual(checked.drift.map((entry) => [entry.jsonpath, entry.found]), [["$.version", "1.0.0"], ["$.plugins[0].version", "1.0.0"]]);
  assert.match(fs.readFileSync(path.join(root, "plugin/plugin.json"), "utf8"), /"version": "1\.0\.0"/);

  syncVersions({ root });
  const text = fs.readFileSync(path.join(root, "plugin/plugin.json"), "utf8");
  assert.equal(text, JSON.stringify({ name: "p", version: "1.2.3", plugins: [{ version: "1.2.3" }] }, null, 2).replaceAll("\n", "\r\n") + "\r\n");
  assert.deepEqual(syncVersions({ root, check: true }).drift, []);
});

test("syncVersions rejects a target field that does not exist", (t) => {
  const root = createTmpDir("opencode-version");
  t.after(() => cleanupTmpDir(root));
  fs.writeFileSync(path.join(root, "package.json"), '{ "version": "1.0.0" }');
  fs.writeFileSync(path.join(root, "package-lock.json"), '{ "version": "1.0.0", "packages": { "": { "version": "1.0.0" } } }');
  fs.writeFileSync(path.join(root, ".release-please-manifest.json"), '{ ".": "1.0.0" }');
  fs.writeFileSync(path.join(root, "x.json"), "{}");
  fs.writeFileSync(path.join(root, "release-please-config.json"), JSON.stringify({ packages: { ".": { "extra-files": [{ type: "json", path: "x.json", jsonpath: "$.a.version" }] } } }));
  assert.throws(() => syncVersions({ root, check: true }), /x\.json has no field at \$\.a\.version/);
});

test("createZip is reproducible and readZip restores names, bytes and modes", () => {
  const entries = [
    { name: "b/run.sh", data: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o755 },
    { name: "a.txt", data: Buffer.from("line\r\n".repeat(100)), mode: 0o644 },
    { name: "empty", data: Buffer.alloc(0), mode: 0o644 },
  ];
  const zip = createZip(entries);
  assert.ok(zip.equals(createZip([...entries].reverse())));
  const read = readZip(zip);
  assert.deepEqual(read.map((entry) => entry.name), ["a.txt", "b/run.sh", "empty"]);
  for (const entry of read) {
    const original = entries.find((candidate) => candidate.name === entry.name);
    assert.ok(original && original.data.equals(entry.data));
    assert.equal(entry.mode, original.mode);
  }
  const corrupt = Buffer.from(zip);
  corrupt[40] = (corrupt[40] ?? 0) ^ 0xff;
  assert.throws(() => readZip(corrupt));
});

test("the marketplace on main installs the compiled plugin of the release branch", () => {
  const text = fs.readFileSync(".claude-plugin/marketplace.json", "utf8");
  assert.deepEqual(sourceProblems(text), []);
  assert.match(sourceProblems(withPluginSource(text, "./plugins/opencode")).join("\n"), /git-subdir/);
  assert.match(sourceProblems(text.replace('"ref": "release"', '"ref": "main"')).join("\n"), /source\.ref is "main", not "release"/);
});

test("the release and local marketplaces differ from main only in the plugin source", (t) => {
  const text = fs.readFileSync(".claude-plugin/marketplace.json", "utf8");
  const main = JSON.parse(text);
  const release = JSON.parse(withPluginSource(text, "./plugins/opencode"));
  assert.equal(release.plugins[0].source, "./plugins/opencode");
  assert.deepEqual({ ...release, plugins: [{ ...release.plugins[0], source: main.plugins[0].source }] }, main);

  const root = createTmpDir("opencode-marketplace");
  t.after(() => cleanupTmpDir(root));
  fs.cpSync(".claude-plugin", path.join(root, ".claude-plugin"), { recursive: true });
  const local = JSON.parse(fs.readFileSync(path.join(writeLocalMarketplace(root), ".claude-plugin/marketplace.json"), "utf8"));
  assert.equal(local.name, main.name);
  assert.equal(local.plugins[0].source, "./opencode");
});

test("the marketplace entry and plugin.json describe the plugin the same way", () => {
  const entry = JSON.parse(fs.readFileSync(".claude-plugin/marketplace.json", "utf8")).plugins[0];
  const manifest = JSON.parse(fs.readFileSync("plugins/opencode/.claude-plugin/plugin.json", "utf8"));
  for (const field of ["name", "displayName", "description", "author", "homepage", "repository", "license", "keywords"]) {
    assert.deepEqual(entry[field], manifest[field], field);
  }
});
