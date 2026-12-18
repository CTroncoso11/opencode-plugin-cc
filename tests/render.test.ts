import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  renderStatus, renderResult, renderSetup, registerReportSection, unregisterReportSection, listReportSections,
} from "../plugins/opencode/src/lib/render.ts";
import { emptyUsage } from "../plugins/opencode/src/core/domain/usage.ts";

describe("renderStatus", () => {
  it("renders empty state", () => {
    const output = renderStatus({ running: [], latestFinished: null, recent: [] });
    assert.ok(output.includes("No OpenCode jobs"));
  });

  it("renders running jobs", () => {
    const output = renderStatus({
      running: [{ id: "task-1", type: "task", phase: "investigating", elapsed: "2m 30s" }],
      latestFinished: null,
      recent: [],
    });
    assert.ok(output.includes("task-1"));
    assert.ok(output.includes("investigating"));
  });
});

describe("renderSetup", () => {
  it("renders installed status", () => {
    const output = renderSetup({ installed: true, version: "1.3.9", serverRunning: true, providers: ["anthropic"], reviewGate: false });
    assert.ok(output.includes("Yes"));
    assert.ok(output.includes("1.3.9"));
    assert.ok(output.includes("anthropic"));
  });

  it("renders not installed status", () => {
    const output = renderSetup({ installed: false });
    assert.ok(output.includes("No"));
  });
});

describe("renderResult", () => {
  it("renders completed job", () => {
    const output = renderResult(
      { id: "task-1", type: "task", status: "completed", elapsed: "5m" },
      { rendered: "Fixed the bug in api.ts" }
    );
    assert.ok(output.includes("task-1"));
    assert.ok(output.includes("Fixed the bug"));
  });

  it("renders failed job", () => {
    const output = renderResult(
      { id: "task-2", type: "task", status: "failed", elapsed: "1m", errorMessage: "Connection timeout" },
      null
    );
    assert.ok(output.includes("Connection timeout"));
  });
});

describe("renderResult header", () => {
  it("always lists agent, model, duration, session and changed files", () => {
    const output = renderResult(
      { id: "task-3", type: "task", status: "completed", elapsed: "12s", agent: "plan", model: "deepseek/deepseek-flash",
        opencodeSessionId: "ses_1", workspace: "/repo",
        filesChanged: { files: ["a.js"], stat: " a.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)" } },
      { rendered: "done" },
    );
    for (const line of ["- **Agent**: plan", "- **Model**: deepseek/deepseek-flash", "- **Duration**: 12s",
      "- **OpenCode Session**: ses_1", "- **Files Changed**: 1 file changed, 1 insertion(+), 1 deletion(-)", " a.js | 2 +-"]) {
      assert.ok(output.includes(line), line);
    }
  });

  it("says unknown or none instead of leaving fields out", () => {
    const output = renderResult({ id: "task-4", type: "task", status: "completed", filesChanged: { files: [], stat: "" } }, null);
    assert.ok(output.includes("- **Model**: agent default"));
    assert.ok(output.includes("- **OpenCode Session**: none"));
    assert.ok(output.includes("- **Files Changed**: none"));
    assert.ok(output.includes("(No output captured)"));
  });
});

describe("report sections", () => {
  const job = { id: "task-5", type: "task", status: "completed", elapsed: "1s", filesChanged: { files: ["a.js"], stat: null } };

  it("builds the base report from header, output and changed-files sections", () => {
    assert.deepEqual(listReportSections().map((s) => s.id), ["header", "output", "changed-files"]);
    assert.match(renderResult(job, { rendered: "done" }), /^## Job: task-5\n\n[^#]+\n\n### Output\n\ndone\n\n### Changed Files\n\n- a\.js$/);
  });

  it("adds a pack section in order and leaves out sections that render nothing", () => {
    registerReportSection({ id: "usage", order: 250, render: (j) => `### Usage\n\n- Steps: ${j.usage?.steps ?? 0}` });
    registerReportSection({ id: "verify", order: 260, render: () => null });
    try {
      const output = renderResult({ ...job, usage: { ...emptyUsage(), steps: 3 } }, { rendered: "done" });
      assert.match(output, /### Output\n\ndone\n\n### Usage\n\n- Steps: 3\n\n### Changed Files\n\n- a\.js$/);
      registerReportSection({ id: "usage", order: 50, render: () => "first" });
      assert.match(renderResult(job, null), /^first\n\n## Job: task-5/);
    } finally {
      unregisterReportSection("usage");
      unregisterReportSection("verify");
    }
    assert.deepEqual(listReportSections().map((s) => s.id), ["header", "output", "changed-files"]);
    assert.throws(() => registerReportSection({ id: "bad", order: Number.NaN, render: () => "" }), /numeric order/);
  });

  it("joins header extras (order 101-199 field lists) to the header fields without a blank line", () => {
    registerReportSection({ id: "ux-details", order: 110, render: () => "- **Title**: Fix login\n- **Continue**: followup task-5" });
    registerReportSection({ id: "inbox", order: 150, render: () => "### Waiting for Input\n\n- one form" });
    registerReportSection({ id: "routing", order: 160, render: () => "- **Routing**: fast" });
    try {
      const output = renderResult(job, { rendered: "done" });
      assert.match(output, /- \*\*Files Changed\*\*: 1 file\(s\)\n- \*\*Title\*\*: Fix login\n- \*\*Continue\*\*: followup task-5\n\n### Waiting for Input/);
      assert.match(output, /- one form\n\n- \*\*Routing\*\*: fast\n\n### Output/, "a field list after a block stays a block");
    } finally {
      for (const id of ["ux-details", "inbox", "routing"]) unregisterReportSection(id);
    }
  });
});
