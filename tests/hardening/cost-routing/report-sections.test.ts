import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ReportJob } from "../../../plugins/opencode/src/core/domain/report.ts";
import type { Usage } from "../../../plugins/opencode/src/core/domain/usage.ts";
import { commandSchema, parseArgs } from "../../../plugins/opencode/src/lib/args.ts";
import { listReportSections, renderResult } from "../../../plugins/opencode/src/lib/render.ts";
import { renderLimits, renderUsage, summarizeUsage } from "../../../plugins/opencode/src/lib/report-sections/cost-limits.ts";
import "../../../plugins/opencode/src/lib/report-sections/model-routing.ts";
import "../../../plugins/opencode/src/lib/job-hooks/model-routing.ts";
import { usageError } from "../../support.ts";

const usageOf = (fields: Partial<Usage>): Usage => ({
  tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0, steps: 0, cacheHitRatio: null, ...fields,
});

const sectionOf = (id: string) => {
  const section = listReportSections().find((candidate) => candidate.id === id);
  assert.ok(section, id);
  return section;
};

describe("usage section", () => {
  it("is empty without usage, or when nothing was used", () => {
    for (const usage of [null, undefined, usageOf({})]) {
      assert.equal(renderUsage(usage), null);
      assert.equal(summarizeUsage(usage), null);
    }
  });

  it("shows a run that cost money, used steps or tokens", () => {
    assert.match(renderUsage(usageOf({ costUSD: 0.5 })) ?? "", /- \*\*Cost\*\*: \$0\.50/);
    assert.match(renderUsage(usageOf({ steps: 2 })) ?? "", /- \*\*Steps\*\*: 2/);
    assert.match(renderUsage(usageOf({ tokens: { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } })) ?? "", /1 input/);
  });

  it("shows the cache line only when there is a ratio, and savings only when positive", () => {
    const base = { costUSD: 1, steps: 1 };
    assert.ok(!renderUsage(usageOf(base))?.includes("Cache"));
    assert.match(renderUsage(usageOf({ ...base, cacheHitRatio: 0.666 })) ?? "", /- \*\*Cache\*\*: 67% of prompt tokens read from cache$/);
    assert.match(renderUsage(usageOf({ ...base, cacheHitRatio: 0, cacheSavingsUSD: 0 })) ?? "", /0% of prompt tokens read from cache$/);
    assert.match(renderUsage(usageOf({ ...base, cacheHitRatio: 0.5, cacheSavingsUSD: 0.25 })) ?? "", /, saved about \$0\.25$/);
    assert.match(renderUsage(usageOf({ ...base, cacheHitRatio: 0.5, cacheSavingsUSD: null })) ?? "", /50% of prompt tokens read from cache$/);
  });

  it("summarizes on one line", () => {
    assert.equal(summarizeUsage(usageOf({ costUSD: 0.5, steps: 2, tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 } })), "- **Cost**: $0.50 · 15 tokens · 2 steps");
    assert.equal(
      summarizeUsage(usageOf({ costUSD: 0.5, steps: 2, cacheHitRatio: 0.25 })),
      "- **Cost**: $0.50 · 0 tokens · 2 steps · 25% from cache",
    );
  });
});

describe("limits section", () => {
  it("is empty without limits, a watchdog stop or warnings", () => {
    assert.equal(renderLimits({}), null);
    assert.equal(renderLimits({ stopReason: "Protected path" }), null);
    assert.equal(renderLimits({ limitWarnings: [] }), null);
    assert.equal(renderLimits({ limits: {} }), null);
  });

  it("lists what was set, why the run stopped and what it passed afterwards", () => {
    const text = renderLimits({ limits: { maxSteps: 3 }, stopReason: "budget: 4 steps passed the limit of 3", limitWarnings: ["size: x", "size: y"] });
    assert.equal(text, [
      "### Limits", "", "- **Set**: max steps 3", "- **Stopped**: budget: 4 steps passed the limit of 3",
      "- **Passed after the run**: size: x", "- **Passed after the run**: size: y",
    ].join("\n"));
  });

  it("says when the size limits could not be checked, and how they were counted", () => {
    const limits = { maxFiles: 1 };
    assert.match(renderLimits({ limits }) ?? "", /- \*\*Size check\*\*: the changes could not be measured/);
    assert.match(renderLimits({ limits, filesChanged: { files: ["a"], stat: null, source: "tools" } }) ?? "", /counted from OpenCode's edit and write tools/);
    assert.ok(!renderLimits({ limits, filesChanged: { files: ["a"], stat: null } })?.includes("Size check"));
    assert.match(renderLimits({ limits: { maxLines: 5 } }) ?? "", /could not be measured/);
    assert.ok(!renderLimits({ limits: { maxSteps: 5 } })?.includes("Size check"));
  });

  it("uses a different label in summaries", () => {
    const summary = sectionOf("limits").summary;
    assert.equal(summary?.({ id: "j", limits: { maxCostUSD: 1 } }), "- **Limits**: max cost $1.00");
    assert.equal(summary?.({ id: "j" }), null);
  });
});

describe("model routing section", () => {
  const section = sectionOf("model-routing");
  const render = (routing: ReportJob["routing"]): string | null => {
    const text = section.render({ id: "j", routing });
    return typeof text === "string" ? text : null;
  };

  it("is empty without routing details", () => {
    assert.equal(render(undefined), null);
    assert.equal(render(null), null);
    assert.equal(render({ profile: null, source: "agent default" }), null);
    assert.equal(section.summary?.({ id: "j" }), null);
  });

  it("names the profile and where it came from", () => {
    assert.equal(render({ profile: "cheap", source: "--model" }), "### Model Routing\n\n- **Profile**: cheap (--model)");
  });

  it("shows a retry's origin and a chain's attempts and usage", () => {
    const text = render({ profile: "smart", source: "escalation", from: "task-1", chain: { attempts: 2, usage: usageOf({ costUSD: 0.12345678, steps: 5 }) } });
    assert.equal(text, [
      "### Model Routing", "", "- **Profile**: smart (escalation)", "- **Escalated From**: task-1", "- **Chain**: 2 attempts, $0.1235, 5 steps",
    ].join("\n"));
    assert.match(render({ profile: null, source: "x", chain: { attempts: 3, usage: null } }) ?? "", /- \*\*Chain\*\*: 3 attempts$/);
  });

  it("shows where a failed job was escalated to, with and without a profile", () => {
    assert.match(render({ profile: null, source: "x", escalation: { to: "task-2", profile: "smart", model: "p/m" } }) ?? "", /- \*\*Escalated To\*\*: task-2 \(profile smart, p\/m\)/);
    assert.match(render({ profile: null, source: "x", escalation: { to: "task-2", profile: null, model: "p/m" } }) ?? "", /- \*\*Escalated To\*\*: task-2 \(p\/m\)/);
  });

  it("shows why a failed job was not escalated, and nothing for an empty decision", () => {
    assert.match(render({ profile: null, source: "x", escalation: { to: null, reason: "the job was cancelled" } }) ?? "", /- \*\*Not Escalated\*\*: the job was cancelled/);
    assert.equal(render({ profile: null, source: "x", escalation: { to: null } }), null);
  });

  it("summarizes as the bare lines", () => {
    assert.equal(section.summary?.({ id: "j", routing: { profile: "cheap", source: "--model", from: "task-0" } }), "- **Profile**: cheap (--model)\n- **Escalated From**: task-0");
  });

  it("prints in a full report between the header fields and the output", () => {
    const report = renderResult({ id: "task-9", type: "task", status: "completed", routing: { profile: "cheap", source: "--model" } }, null);
    assert.match(report, /- \*\*Profile\*\*: cheap \(--model\)/);
  });
});

describe("--escalate option", () => {
  const parse = (argv: ReadonlyArray<string>): void => {
    const schema = commandSchema("task");
    const { options, positional } = parseArgs(argv, schema);
    for (const validate of schema.validators) validate(options, positional, "/work");
  };

  it("takes an optional list on task, without eating the task text", () => {
    const schema = commandSchema("task");
    assert.deepEqual(parseArgs(["--escalate", "Fix"], schema), { options: { escalate: true }, positional: ["Fix"] });
    assert.equal(parseArgs(["--escalate=a,b", "Fix"], schema).options["escalate"], "a,b");
  });

  it("rejects an empty list", () => {
    assert.throws(() => parse(["--escalate=", "go"]), usageError(/--escalate= needs a list of profiles/));
  });

  it("rejects a bare list that would be read as task text", () => {
    assert.throws(() => parse(["--escalate", "cheap,smart", "go"]), usageError(/only as --escalate=cheap,smart/));
    assert.throws(() => parse(["--escalate", "cheap,vendor/model#high"]), usageError(/only as --escalate=cheap,vendor\/model#high/));
  });

  it("accepts task text that only looks similar", () => {
    assert.doesNotThrow(() => parse(["--escalate", "Fix the bug"]));
    assert.doesNotThrow(() => parse(["--escalate", "cheap", "go"]));
    assert.doesNotThrow(() => parse(["--escalate"]));
    assert.doesNotThrow(() => parse(["--escalate=cheap,smart", "cheap,smart"]));
    assert.doesNotThrow(() => parse(["Fix it"]));
  });
});
