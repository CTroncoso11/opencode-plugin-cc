import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { CLIENT_PACKAGE, checkClient, installedClientVersion, main, parsePin, pinnedClientVersion, satisfiesPin } from "../.github/scripts/opencode-client.mjs";
import { runCommand } from "../plugins/opencode/src/lib/process.ts";

const SCRIPT = path.resolve(".github/scripts/opencode-client.mjs");

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function fakeRepo(t, { pinned = "2.6.3", installed = "2.6.3", hoisted = true } = {}) {
  const root = createTmpDir("opencode-ci");
  t.after(() => cleanupTmpDir(root));
  const pluginDir = path.join(root, "plugins/opencode");
  writeJson(path.join(pluginDir, "package.json"), { dependencies: { [CLIENT_PACKAGE]: pinned } });
  if (installed) {
    const modules = hoisted ? root : pluginDir;
    writeJson(path.join(modules, "node_modules", CLIENT_PACKAGE, "package.json"), { name: CLIENT_PACKAGE, version: installed });
  }
  return pluginDir;
}

test("reads the pinned client and finds the installed one by walking up like Node", (t) => {
  const hoisted = fakeRepo(t, { pinned: "2.6.3", installed: "2.7.0" });
  assert.equal(pinnedClientVersion(hoisted), "2.6.3");
  assert.equal(installedClientVersion(hoisted), "2.7.0");
  const nested = fakeRepo(t, { installed: "2.6.1", hoisted: false });
  assert.equal(installedClientVersion(nested), "2.6.1");
  assert.equal(installedClientVersion(fakeRepo(t, { installed: null })), null);
});

test("pinned channel needs the pinned version installed", () => {
  assert.deepEqual(checkClient({ channel: "pinned", pinned: "2.6.3", installed: "2.6.3" }).errors, []);
  const drift = checkClient({ channel: "pinned", pinned: "2.6.3", installed: "2.7.0" });
  assert.equal(drift.ok, false);
  assert.match(drift.errors[0], /2\.7\.0 is installed, expected 2\.6\.3 \(pinned\)/);
  assert.match(checkClient({ channel: "pinned", pinned: "2.6.3", installed: null }).errors[0], /not installed/);
});

test("latest channel checks the expected version and notes a newer release than the pin", () => {
  const newer = checkClient({ channel: "latest", pinned: "2.6.3", installed: "2.7.0", expected: "2.7.0" });
  assert.equal(newer.ok, true);
  assert.deepEqual(newer.notices, [`${CLIENT_PACKAGE} latest is 2.7.0; the plugin pins 2.6.3.`]);
  const same = checkClient({ channel: "latest", pinned: "2.6.3", installed: "2.6.3", expected: "2.6.3" });
  assert.deepEqual([same.ok, same.notices], [true, []]);
  const stale = checkClient({ channel: "latest", pinned: "2.6.3", installed: "2.6.3", expected: "2.7.0" });
  assert.equal(stale.ok, false);
  assert.throws(() => checkClient({ channel: "beta", pinned: "2.6.3", installed: "2.6.3" }), /Unknown channel/);
  for (const expected of [undefined, null, ""]) {
    assert.throws(() => checkClient({ channel: "latest", pinned: "2.6.3", installed: "2.7.0", expected }), /needs the expected version/);
  }
});

test("a range pin accepts matching installs and notes only versions other than its base", () => {
  assert.deepEqual(parsePin("^2.6.3"), { operator: "^", version: "2.6.3" });
  assert.deepEqual(parsePin("=v2.6.3"), { operator: "", version: "2.6.3" });
  assert.throws(() => parsePin(">=2.6.3 <3"), /Unsupported @opencode\/client pin/);
  for (const [installed, spec, ok] of [
    ["2.6.3", "2.6.3", true], ["2.6.4", "2.6.3", false],
    ["2.6.3", "^2.6.3", true], ["2.9.0", "^2.6.3", true], ["2.6.2", "^2.6.3", false], ["3.0.0", "^2.6.3", false],
    ["2.6.9", "~2.6.3", true], ["2.7.0", "~2.6.3", false],
    ["0.6.9", "^0.6.3", true], ["0.7.0", "^0.6.3", false], ["0.0.4", "^0.0.3", false],
    ["2.7.0-beta.1", "^2.6.3", false], ["2.6.3-beta.1", "2.6.3-beta.1", true], [null, "^2.6.3", false],
  ]) assert.equal(satisfiesPin(installed, spec), ok, `${installed} vs ${spec}`);
  assert.deepEqual(checkClient({ channel: "pinned", pinned: "^2.6.3", installed: "2.6.5" }).errors, []);
  assert.match(checkClient({ channel: "pinned", pinned: "~2.6.3", installed: "2.7.0" }).errors[0], /expected ~2\.6\.3 \(pinned\)/);
  assert.deepEqual(checkClient({ channel: "latest", pinned: "^2.6.3", installed: "2.6.3", expected: "2.6.3" }).notices, []);
  assert.deepEqual(checkClient({ channel: "latest", pinned: "^2.6.3", installed: "2.7.0", expected: "2.7.0" }).notices,
    [`${CLIENT_PACKAGE} latest is 2.7.0; the plugin pins ^2.6.3.`]);
});

test("main writes the GitHub step summary and annotations", (t) => {
  const pluginDir = fakeRepo(t, { installed: "2.7.0" });
  const summary = path.join(path.dirname(path.dirname(pluginDir)), "summary.md");
  const logs = [];
  const log = (line) => logs.push(line);
  const env = { GITHUB_STEP_SUMMARY: summary, OPENCODE_CLIENT_EXPECT: "2.7.0" };
  assert.equal(main(["check", "--channel", "latest", "--plugin-dir", pluginDir], env, log), 0);
  assert.equal(main(["check", "--plugin-dir", pluginDir], env, log), 1);
  assert.ok(logs.includes(`::notice title=OpenCode client::${CLIENT_PACKAGE} latest is 2.7.0; the plugin pins 2.6.3.`));
  assert.ok(logs.some((line) => line.startsWith("::error title=OpenCode client::")));
  const written = fs.readFileSync(summary, "utf8");
  assert.match(written, /- @opencode\/client: channel latest, installed 2\.7\.0, pinned 2\.6\.3/);
  assert.match(written, /expected 2\.6\.3 \(pinned\)/);
  assert.throws(() => main(["check", "--channel"]), /needs a value/);
  assert.throws(() => main(["verify"]), /Usage/);
});

test("the CLI exits 2 on bad usage and on the latest channel without an expected version", async () => {
  const result = await runCommand(process.execPath, [SCRIPT, "check", "--bogus", "x"]);
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /Unknown option --bogus/);
  for (const expect of [undefined, ""]) {
    const latest = await runCommand(process.execPath, [SCRIPT, "check", "--channel", "latest"], { env: { OPENCODE_CLIENT_EXPECT: expect } });
    assert.equal(latest.exitCode, 2);
    assert.match(latest.stderr, /needs the expected version/);
  }
});

test("the CLI runs when started through a symlink", async (t) => {
  const dir = createTmpDir("opencode-ci-link");
  t.after(() => cleanupTmpDir(dir));
  const link = path.join(dir, "oc.mjs");
  try {
    fs.symlinkSync(SCRIPT, link, "file");
  } catch (error) {
    t.skip(`symlinks are not available: ${error.code}`);
    return;
  }
  const result = await runCommand(process.execPath, [link, "check", "--bogus", "x"]);
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /Unknown option --bogus/);
});

test("the CI workflow runs weekly and on PRs with a pinned and a latest client on Node 22", () => {
  const workflow = fs.readFileSync(".github/workflows/ci.yml", "utf8").replace(/\r\n/g, "\n");
  assert.match(workflow, /^\s+pull_request:/m);
  assert.match(workflow, /^\s+schedule:\n\s+- cron: "\d+ \d+ \* \* [0-6]"/m);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /- node: 22\n\s+client: pinned/);
  assert.match(workflow, /- node: 22\n\s+client: latest/);
  assert.match(workflow, /if: matrix\.client == 'latest'/);
  assert.match(workflow, /continue-on-error: \$\{\{ matrix\.client == 'latest' && \(github\.event_name == 'push' \|\| github\.event_name == 'pull_request'\) \}\}/);
  assert.match(workflow, /npm install --no-save [^\n]*--workspace plugins\/opencode "@opencode\/client@\$version"/);
  assert.match(workflow, /node \.github\/scripts\/opencode-client\.mjs check --channel \$\{\{ matrix\.client \}\}/);
  assert.match(workflow, /- run: set -o pipefail; npm test 2>&1 \| tee test.log/);
  assert.match(workflow, /run: node scripts\/test-annotations.mjs test.log/);
});

const readFile = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const jobs = (workflow) => workflow.split(/^  (?=[a-z-]+:\n)/m).slice(1);

test("every pipeline job has a timeout, and the check job runs on Linux, Windows and macOS with annotated Node and Bun tests", () => {
  for (const file of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    for (const job of jobs(readFile(file).split(/^jobs:\n/m)[1] ?? "")) assert.match(job, /^    timeout-minutes: \d+$/m, `${file}: ${job.split("\n")[0]}`);
  }
  const ci = readFile(".github/workflows/ci.yml");
  assert.match(ci, /\|\| '\["ubuntu-latest", "windows-latest", "macos-latest"\]'/);
  assert.match(ci, /npm test --ignore-scripts 2>&1 \| tee test.log/);
  assert.match(ci, /npm run test:bun -- --reporter=junit --reporter-outfile=bun-junit.xml/);
  assert.match(ci, /node scripts\/test-annotations.mjs bun-junit.xml/);
  const bunVersions = new Set([...readFile(".github/workflows/ci.yml").matchAll(/bun-version: (\S+)/g), ...readFile(".github/workflows/release.yml").matchAll(/bun-version: (\S+)/g)].map((match) => match[1]));
  assert.equal(bunVersions.size, 1, "one Bun version everywhere");
});

test("a release stays a draft until its tag is tested, built and its files are attached", () => {
  const config = JSON.parse(readFile("release-please-config.json"));
  assert.equal(config.draft, true);
  assert.equal(config["force-tag-creation"], true);
  assert.match(config["pull-request-title-pattern"], /\$\{component\}/);
  const release = readFile(".github/workflows/release.yml");
  assert.match(release, /^  workflow_dispatch:$/m);
  const publish = release.slice(release.indexOf("  publish:"));
  const order = ["run: npm run check", "run: npm run test:bun", "release-dry-run.mjs", "gh release upload", "--draft=false"].map((step) => publish.indexOf(step));
  assert.ok(order.every((index) => index > 0), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "the release is made public last");
});

test("Dependabot keeps the pinned actions and the npm dependencies up to date", () => {
  const dependabot = readFile(".github/dependabot.yml");
  assert.match(dependabot, /package-ecosystem: github-actions/);
  assert.match(dependabot, /package-ecosystem: npm/);
  assert.match(dependabot, /dependency-name: typescript/);
});

test("pushes and pull requests do not wait for a macOS runner: GitHub often has none free", () => {
  const check = jobs(readFile(".github/workflows/ci.yml").split(/^jobs:\n/m)[1] ?? "").find((job) => job.startsWith("check:")) ?? "";
  assert.match(check, /\(github\.event_name == 'push' \|\| github\.event_name == 'pull_request'\) && '\["ubuntu-latest", "windows-latest"\]'/);
  assert.doesNotMatch(check, /^    continue-on-error:/m);
});

test("source maps ship as their own release asset, never in the release zip or on the release branch", () => {
  const release = readFile(".github/workflows/release.yml");
  assert.match(release, /gh release upload "\$TAG" "\$OUT\/opencode-plugin-cc-v\$VERSION\.zip" "\$OUT\/opencode-plugin-cc-v\$VERSION-sourcemaps\.zip" "\$OUT\/SHA256SUMS"/);
  assert.match(release, /unzip -tq "\$OUT\/opencode-plugin-cc-v\$VERSION-sourcemaps\.zip"/);
  const dryRun = readFile("scripts/release-dry-run.mjs");
  assert.ok(dryRun.indexOf("unlicensedPackages(path.join(ROOT") < dryRun.indexOf("const entries = releaseEntries()"), "the license check reads the maps before they are stripped");
  assert.match(dryRun, /listFiles\(dist\)\.filter\(\(file\) => !isSourceMap\(file\)\)/);
});

test("publish-release.sh leaves source maps off the release branch", async (t) => {
  const root = createTmpDir("opencode-publish");
  t.after(() => cleanupTmpDir(root));
  const tree = path.join(root, "tree");
  fs.mkdirSync(path.join(tree, "dist"), { recursive: true });
  fs.writeFileSync(path.join(tree, "dist", "a.mjs"), "export {};\n//# sourceMappingURL=a.mjs.map\n");
  fs.writeFileSync(path.join(tree, "dist", "a.mjs.map"), "{}");
  const remote = path.join(root, "remote.git");
  assert.equal((await runCommand("git", ["init", "-q", "--bare", remote])).exitCode, 0);
  const posixPath = (file) => file.split(path.sep).join("/");
  const published = await runCommand("sh", ["scripts/publish-release.sh", posixPath(tree), "9.9.9", "abc", posixPath(remote)]);
  assert.equal(published.exitCode, 0, published.stderr);
  const files = await runCommand("git", ["--git-dir", remote, "ls-tree", "-r", "--name-only", "release"]);
  assert.deepEqual(files.stdout.trim().split("\n"), ["dist/a.mjs"]);
});
