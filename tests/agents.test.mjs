import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTmpDir, cleanupTmpDir } from "./helpers.mjs";
import { serveV2 } from "./v2-fixture.mjs";
import { resolveExecutable } from "../plugins/opencode/src/lib/process.ts";
import { runCommand } from "./promise-api/process.ts";

const PLUGIN = path.resolve("plugins/opencode");
const AGENTS = ["opencode-worker", "opencode-investigator"];
const FORWARDING = path.join(PLUGIN, "skills", "opencode-forwarding", "SKILL.md");
const SH = resolveExecutable("sh");

/** @returns {{ fields: Record<string, string|string[]>, body: string }} */
function readAgent(name) {
  const text = fs.readFileSync(path.join(PLUGIN, "agents", `${name}.md`), "utf8");
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, `${name} has frontmatter`);
  const fields = {};
  let list = null;
  for (const line of match[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s+(.+)$/);
    if (item && list) {
      list.push(item[1].trim());
      continue;
    }
    const pair = line.match(/^([A-Za-z]+):\s*(.*)$/);
    assert.ok(pair, `${name}: unexpected frontmatter line "${line}"`);
    if (pair[2] === "") {
      list = [];
      fields[pair[1]] = list;
    } else {
      list = null;
      fields[pair[1]] = pair[2];
    }
  }
  return { fields, body: match[2] };
}

/** The fenced block of `lang` that follows `heading` in the forwarding skill, with LF line ends as the Bash tool gets it. */
function skillBlock(heading, lang) {
  const text = fs.readFileSync(FORWARDING, "utf8").replaceAll("\r\n", "\n");
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `skill has "${heading}"`);
  const block = text.slice(start).match(new RegExp("```" + lang + "\\n([\\s\\S]*?)```"));
  assert.ok(block, `skill has a ${lang} block after "${heading}"`);
  return block[1].replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN.replace(/\\/g, "/"));
}

describe("plugin agents", () => {
  for (const name of AGENTS) {
    it(`${name} is a Bash-only Haiku forwarder that preloads the forwarding skill`, () => {
      const { fields, body } = readAgent(name);
      assert.equal(fields.name, name);
      assert.equal(fields.tools, "Bash");
      assert.equal(fields.model, "haiku");
      assert.equal(fields.effort, "low");
      const rounds = Number(/Run step 2 at most (\d+) times/.exec(fs.readFileSync(FORWARDING, "utf8"))?.[1]);
      assert.ok(Number(fields.maxTurns) >= rounds + 2, "the run call, every wait round and the answer fit in maxTurns");
      assert.ok(Number(fields.maxTurns) < 30, "fewer turns than the old start-and-poll flow");
      assert.ok(rounds * 570 + 570 >= 4 * 3600, "the wait rounds cover the default 4-hour job timeout");
      assert.equal(fields.omitClaudeMd, "true");
      assert.deepEqual(fields.skills, ["opencode-forwarding"]);
      assert.ok(String(fields.description).includes("--cwd"), "the description tells callers to pass --cwd");
      assert.ok(body.includes("opencode-forwarding"));
      for (const ignored of ["permissionMode", "hooks", "mcpServers", "initialPrompt"]) {
        assert.equal(fields[ignored], undefined, `${ignored} is ignored for plugin agents`);
      }
    });
  }

  it("the investigator is always read-only", () => {
    const { body } = readAgent("opencode-investigator");
    assert.match(body, /Always pass `--agent plan`/);
    assert.match(body, /ERROR: opencode-investigator is read-only/);
  });

  it("no agent or forwarding text hard-codes an OpenCode model", () => {
    const texts = [...AGENTS.map((name) => fs.readFileSync(path.join(PLUGIN, "agents", `${name}.md`), "utf8")),
      fs.readFileSync(FORWARDING, "utf8")];
    for (const text of texts) {
      assert.doesNotMatch(text, /deepseek|anthropic\/|openai\/|opencode\/[a-z]/i);
    }
  });
});

describe("forwarding skill commands", { skip: !SH && "sh is not on PATH" }, () => {
  it("pass --progress to both blocking calls, so progress lines reach the subagent transcript", () => {
    assert.match(skillBlock("## Step 1", "bash"), /run --unattended --progress /);
    assert.match(skillBlock("## Step 2", "bash"), /wait-and-result <task-id> --max-wait 570 --progress/);
  });

  it("run the job from a temp file in one blocking call, wait for a running job, and leave no temp file", async (t) => {
    const { baseUrl, calls } = await serveV2(t);
    const data = createTmpDir("opencode-agent-data");
    const workspace = createTmpDir("opencode-agent-ws");
    const tmp = createTmpDir("opencode-agent-tmp");
    t.after(() => [data, workspace, tmp].forEach(cleanupTmpDir));
    const env = {
      ...process.env,
      OPENCODE_SERVER_URL: baseUrl,
      OPENCODE_SERVER_PASSWORD: "fixture",
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_COMPANION_DATA: data,
      OPENCODE_COMPLETION_POLL_MS: "10",
      OPENCODE_PROMPT_TIMEOUT_MS: "5000",
      OPENCODE_PLUGIN_MODEL: "",
      TMPDIR: tmp,
      NODE_COMPILE_CACHE: path.join(data, "compile-cache"),
    };
    const task = [
      `Quotes "double" and 'single', $HOME, \`backticks\`, $(not run)`,
      "a & b | c ; d %PATH% !bang! <in> >out \\",
      "OPENCODE_TASK_EOF is only a word here",
    ].join("\n");
    const folder = workspace.replace(/\\/g, "/");

    const start = skillBlock("## Step 1", "bash")
      .replace("<task text>", () => task)
      .replace("<target folder>", () => folder)
      .replace(" <options>", "");
    const ran = await runCommand(SH, ["-c", start], { env, cwd: tmp });
    assert.equal(ran.exitCode, 0, ran.stderr);
    const id = ran.stderr.match(/OpenCode task started: (\S+)/)?.[1];
    assert.ok(id, ran.stderr);
    assert.match(ran.stdout, new RegExp(`^## Job: ${id}`));
    assert.match(ran.stdout, /- \*\*Status\*\*: completed/);
    assert.deepEqual(fs.readdirSync(tmp), [], "the prompt file is deleted");
    const prompts = calls.filter((c) => c.path.endsWith("/prompt")).map((c) => c.body.text);
    assert.deepEqual(prompts, [task], "the task text reaches OpenCode unchanged");
    const rules = calls.filter((c) => c.method === "PATCH").at(-1).body.permissions;
    assert.ok(rules.some((p) => p.action === "question" && p.effect === "deny"), "the forwarded job runs unattended");

    const script = path.join(PLUGIN, "src", "opencode-companion.ts");
    const started = await runCommand(process.execPath, [script, "task", "--background", "--cwd", folder, "Second task"], { env });
    const second = started.stdout.match(/background: (\S+)/)?.[1];
    assert.ok(second, started.stderr);
    const wait = skillBlock("## Step 2", "bash").replace("<task-id>", second);
    const waited = await runCommand(SH, ["-c", wait], { env });
    assert.equal(waited.exitCode, 0, waited.stderr);
    assert.match(waited.stdout, new RegExp(`^## Job: ${second}`));
  });
});
