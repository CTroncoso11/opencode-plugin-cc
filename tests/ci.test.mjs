import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { CLIENT_PACKAGE, checkClient, installedClientVersion, main, pinnedClientVersion } from "../.github/scripts/opencode-client.mjs";
import { runCommand } from "../plugins/opencode/scripts/lib/process.mjs";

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

test("the CLI exits 2 on bad usage", async () => {
  const result = await runCommand(process.execPath, [SCRIPT, "check", "--bogus", "x"]);
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /Unknown option --bogus/);
});

test("the test workflow runs weekly and on PRs with a pinned and a latest client on Node 22", () => {
  const workflow = fs.readFileSync(".github/workflows/test.yml", "utf8").replace(/\r\n/g, "\n");
  assert.match(workflow, /^\s+pull_request:/m);
  assert.match(workflow, /^\s+schedule:\n\s+- cron: "\d+ \d+ \* \* [0-6]"/m);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /- node: 22\n\s+client: pinned/);
  assert.match(workflow, /- node: 22\n\s+client: latest/);
  assert.match(workflow, /if: matrix\.client == 'latest'/);
  assert.match(workflow, /npm install --no-save [^\n]*--workspace plugins\/opencode "@opencode\/client@\$version"/);
  assert.match(workflow, /node \.github\/scripts\/opencode-client\.mjs check --channel \$\{\{ matrix\.client \}\}/);
  assert.match(workflow, /- run: npm test/);
});
