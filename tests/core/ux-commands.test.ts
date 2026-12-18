import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Effect, Exit } from "effect";
import { toArgv } from "../../plugins/opencode/src/core/commands/followup.ts";
import { describeSync, planSync, syncRules } from "../../plugins/opencode/src/core/commands/sync-rules.ts";
import { exitCodeOf } from "../../plugins/opencode/src/core/errors.ts";
import { renderBlock } from "../../plugins/opencode/src/lib/rules-sync.ts";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { jsonField } from "../support.ts";
import { makeWorld, run } from "./fakes.ts";

const tmp = (t: TestContext): string => {
  const dir = fs.realpathSync.native(createTmpDir("ux-core"));
  t.after(() => cleanupTmpDir(dir));
  return dir;
};

const rules = [{ source: "CLAUDE.md", text: "- one" }];

test("planSync names what a sync or a removal does to the target", () => {
  const block = renderBlock(rules);
  assert.deepEqual(planSync(null, rules), { next: block, outcome: "created" });
  assert.equal(planSync("# Mine\n", rules).outcome, "added");
  assert.deepEqual(planSync(block, rules), { next: block, outcome: "unchanged" });
  assert.equal(planSync(block, [{ source: "CLAUDE.md", text: "- two" }]).outcome, "updated");
  assert.deepEqual(planSync(`# Mine\n\n${block}`, null), { next: "# Mine\n", outcome: "removed" });
  assert.deepEqual(planSync(null, null), { next: null, outcome: "no-block" });
  assert.equal(describeSync({ target: "AGENTS.md", sources: ["CLAUDE.md"], outcome: "updated" }, true),
    "AGENTS.md is out of date from CLAUDE.md; run sync-rules to update it.");
  assert.equal(describeSync({ target: "AGENTS.md", sources: [], outcome: "no-block" }, false), "AGENTS.md has no managed rules block.");
});

test("sync-rules writes the block, then --check passes and --remove deletes a file it created", async (t) => {
  const dir = tmp(t);
  const { layer } = makeWorld();
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "- one\n");
  const created = await run(syncRules(["--cwd", dir, "--json"]), layer);
  assert.equal(created.value, 0);
  assert.deepEqual(jsonField(created.stdout.join("\n")), { target: "AGENTS.md", sources: ["CLAUDE.md"], outcome: "created", written: true, upToDate: false });
  assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), renderBlock(rules));

  const checked = await run(syncRules(["--cwd", dir, "--check"]), layer);
  assert.equal(checked.value, 0);
  assert.deepEqual(checked.stdout, ["AGENTS.md is up to date from CLAUDE.md."]);

  const removed = await run(syncRules(["--cwd", dir, "--remove"]), layer);
  assert.deepEqual(removed.stdout, ["Removed the managed rules block from AGENTS.md."]);
  assert.ok(!fs.existsSync(path.join(dir, "AGENTS.md")));
});

test("sync-rules fails with the exit code of its error", async (t) => {
  const dir = tmp(t);
  const { layer } = makeWorld();
  const failure = async (argv: ReadonlyArray<string>) => {
    const { value } = await run(Effect.exit(syncRules(argv)), layer);
    const error = Exit.findErrorOption(value);
    return error._tag === "Some" ? error.value : assert.fail("no typed failure");
  };
  const missing = await failure(["--cwd", dir]);
  assert.equal(exitCodeOf(missing), 4);
  assert.match(missing.message, /^No rules found: none of CLAUDE\.md, \.claude\/CLAUDE\.md exists in /);
  assert.equal(exitCodeOf(await failure(["--cwd", dir, "--check", "--remove"])), 3);
  assert.equal(exitCodeOf(await failure(["--cwd", dir, "--target", "../x.md"])), 3);
  assert.equal(exitCodeOf(await failure(["--cwd", dir, "--source", "AGENTS.md"])), 3);
});

test("followup writes parsed options back as arguments", () => {
  assert.deepEqual(toArgv({ notify: true, model: "a/b", file: ["/x", "/y"] }), ["--notify", "--model=a/b", "--file=/x", "--file=/y"]);
});
