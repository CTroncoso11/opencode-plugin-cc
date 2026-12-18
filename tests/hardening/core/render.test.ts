import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isFieldList, listReportSections, registerReportSection, renderNativeReview, renderResult, renderSetup, renderStatus,
  unregisterReportSection, type ReportJob,
} from "../../../plugins/opencode/src/lib/render.ts";
import { REPORT_ORDER } from "../../../plugins/opencode/src/core/domain/report.ts";

const job = (fields: Partial<ReportJob> & Pick<ReportJob, "id">): ReportJob => ({ type: "task", ...fields });

const snapshot = (running: ReportJob[], latestFinished: ReportJob | null = null, recent: ReportJob[] = []) => ({ running, latestFinished, recent });

test("an empty status shows the default or a custom message", () => {
  assert.equal(renderStatus(snapshot([])), "No OpenCode jobs found for this workspace.");
  assert.equal(renderStatus(snapshot([]), { emptyMessage: "nothing" }), "nothing");
});

test("running jobs show their phase, preview, progress and background jobs", () => {
  const text = renderStatus(snapshot([
    job({ id: "a", status: "running", title: "Fix bug", elapsed: "5s", progressPreview: "line1\nline2", workspace: "/w", progress: { steps: 3 } as never }),
    job({ id: "b", status: "running", breadcrumb: "reading", progressPreview: "hidden" }),
    job({ id: "c", status: "waiting-input", phase: "x" }),
    job({ id: "d", status: "running", phase: "editing", backgroundJobs: [{ id: "bg", kind: "shell", status: "running", title: "npm test", startedAt: 1_000, completedAt: 3_000 } as never] }),
  ]), { showWorkspace: true });
  assert.match(text, /## Running Jobs/);
  assert.match(text, /- \*\*a\*\* \(task\) "Fix bug" \[\/w\] — running — 5s/);
  assert.match(text, /  > line1\n {2}> line2/);
  assert.match(text, /- \*\*b\*\* \(task\) — reading — just started/);
  assert.doesNotMatch(text, /hidden/);
  assert.match(text, /- \*\*c\*\* \(task\) — waiting for input/);
  assert.match(text, /Background: shell running: npm test \(2s\)/);
  assert.doesNotMatch(renderStatus(snapshot([job({ id: "a", status: "running" })])), /\[/);
});

test("the latest finished job shows its error, running background jobs and escalation links", () => {
  const text = renderStatus(snapshot([], job({
    id: "f", status: "failed", stopReason: "budget: too much", errorMessage: "boom", elapsed: "1m 2s",
    routing: { from: "task-1", escalation: { to: "task-3" } } as never,
    backgroundJobs: [{ id: "bg", kind: "agent", status: "running", title: "sub" } as never],
  }), [job({ id: "f", status: "failed" }), job({ id: "g", status: "completed", elapsed: "2s" }), job({ id: "h", status: "cancelled", routing: { from: "x" } as never })]));
  assert.match(text, /## Latest Finished/);
  assert.match(text, /failed \(stopped: budget\)/);
  assert.match(text, /retry of task-1, escalated to task-3/);
  assert.match(text, /  Error: boom/);
  assert.match(text, /Background: agent running/);
  assert.match(text, /## Recent Jobs/);
  assert.match(text, /- \*\*g\*\* \(task\) — completed — 2s/);
  assert.match(text, /- \*\*h\*\* \(task\) — cancelled — undefined — retry of x/);
  assert.doesNotMatch(text, /- \*\*f\*\*.*\n\n.*Recent Jobs[\s\S]*\*\*f\*\* \(task\) — failed — undefined/);
  const finished = renderStatus(snapshot([], job({ id: "ok", status: "completed", backgroundJobs: [{ id: "bg", kind: "agent", status: "completed", title: "t" } as never] }), []));
  assert.doesNotMatch(finished, /Background/);
  const noTo = renderStatus(snapshot([], job({ id: "n", status: "completed", routing: { escalation: "plain" } as never })));
  assert.doesNotMatch(noTo, /escalated/);
});

test("report sections register, replace, validate and unregister", () => {
  const section = { id: "hard-core-test", order: REPORT_ORDER.footer + 1, render: () => "tail" };
  registerReportSection(section);
  assert.equal(listReportSections().at(-1)?.id, "hard-core-test");
  registerReportSection({ ...section, render: () => "replaced" });
  assert.equal(listReportSections().filter((entry) => entry.id === "hard-core-test").length, 1);
  assert.equal(renderResult(job({ id: "x", status: "completed" })).endsWith("replaced"), true);
  assert.equal(unregisterReportSection("hard-core-test"), true);
  assert.equal(unregisterReportSection("hard-core-test"), false);
  const bad = (value: unknown) => assert.throws(() => registerReportSection(value as never), TypeError);
  bad({ id: "", order: 1, render: () => "x" });
  bad({ id: "a", order: Number.NaN, render: () => "x" });
  bad({ id: "a", order: 1, render: "no" });
});

test("a report prints the header, output and changed files in order", () => {
  const report = renderResult(job({ id: "r", status: "completed", model: "m", elapsed: "3s", result: "done", filesChanged: { files: ["a.ts", "b.ts"], stat: "x\n 2 files changed" } as never }));
  const header = report.indexOf("## Job: r");
  const output = report.indexOf("### Output");
  const files = report.indexOf("### Changed Files");
  assert.ok(header === 0 && output > header && files > output);
  assert.match(report, /\*\*Files Changed\*\*: 2 files changed/);
  assert.match(report, /```\nx\n 2 files changed\n```/);
});

test("output falls back from rendered to summary to the job result, and failures show the error", () => {
  assert.match(renderResult(job({ id: "r", status: "completed" }), { rendered: "R", summary: "S" }), /### Output\n\nR/);
  assert.match(renderResult(job({ id: "r", status: "completed" }), { summary: "S" }), /### Output\n\nS/);
  assert.match(renderResult(job({ id: "r", status: "completed" })), /\(No output captured\)/);
  assert.match(renderResult(job({ id: "r", status: "failed", errorMessage: "bad" })), /### Error\n\nbad/);
  assert.match(renderResult(job({ id: "r", status: "cancelled" })), /### Error\n\nUnknown error/);
  assert.doesNotMatch(renderResult(job({ id: "r", status: "waiting-input", inbox: [{ id: "i", kind: "question", title: "Q" } as never] })), /### Output|### Error/);
});

test("changed files come from the job, the data file or the changed file list", () => {
  assert.match(renderResult(job({ id: "r", status: "completed" }), { filesChanged: { files: ["z.ts"] } }), /- z\.ts/);
  assert.match(renderResult(job({ id: "r", status: "completed" }), { changedFiles: ["q.ts", "w.ts"] }), /2 file\(s\)/);
  assert.match(renderResult(job({ id: "r", status: "completed", filesChanged: { files: [] } as never })), /Files Changed\*\*: none/);
  const unknown = renderResult(job({ id: "r", status: "completed" }));
  assert.match(unknown, /Files Changed\*\*: unknown/);
  assert.doesNotMatch(unknown, /### Changed Files/);
});

test("a section made of field lines joins the header list, other sections stand alone", () => {
  registerReportSection({ id: "hard-core-extra", order: REPORT_ORDER.headerFields, render: () => "- **Extra**: yes" });
  registerReportSection({ id: "hard-core-note", order: REPORT_ORDER.beforeOutput, render: () => "plain note" });
  registerReportSection({ id: "hard-core-empty", order: REPORT_ORDER.beforeOutput + 1, render: () => "" });
  try {
    const report = renderResult(job({ id: "r", status: "completed", result: "ok" }));
    assert.match(report, /\*\*Files Changed\*\*: unknown\n- \*\*Extra\*\*: yes\n\nplain note\n\n### Output/);
  } finally {
    for (const id of ["hard-core-extra", "hard-core-note", "hard-core-empty"]) unregisterReportSection(id);
  }
  assert.equal(isFieldList("- a\n- b"), true);
  assert.equal(isFieldList("- a\nb"), false);
});

test("a native review keeps its target and falls back for an empty body", () => {
  assert.equal(renderNativeReview("  body ", { label: "main" }), "# OpenCode Review\n\nTarget: main\n\nbody\n");
  assert.match(renderNativeReview("", { label: "x" }), /without any output/);
  assert.match(renderNativeReview(null, { label: "x" }), /without any output/);
  assert.match(renderNativeReview(undefined, { label: "x" }), /without any output/);
});

test("setup shows what is known and nudges when no provider is set", () => {
  const full = renderSetup({
    installed: true, version: "2.6", serverRunning: false, serverVersion: "2.6.3", clientVersion: "2.6.0", versionWarning: "old",
    providers: ["deepseek"], reviewGate: true,
  });
  assert.match(full, /Installed\*\*: Yes/);
  assert.match(full, /Server Running\*\*: No/);
  assert.match(full, /Server Version\*\*: 2\.6\.3 \(bundled client 2\.6\.0\)/);
  assert.match(full, /Warning\*\*: old/);
  assert.match(full, /Configured Providers\*\*: deepseek/);
  assert.match(full, /Review Gate\*\*: Enabled/);
  assert.match(renderSetup({ installed: true, serverVersion: "1" }), /bundled client unknown/);
  assert.match(renderSetup({ installed: true, serverRunning: true, providersError: "down", reviewGate: false }), /Could not list providers: down[\s\S]*Server Running\*\*: Yes|Server Running\*\*: Yes[\s\S]*Could not list providers: down/);
  assert.match(renderSetup({ installed: true, providers: [] }), /None configured/);
  const missing = renderSetup({ installed: false });
  assert.match(missing, /Installed\*\*: No/);
  assert.doesNotMatch(missing, /Providers/);
  assert.match(renderSetup({ installed: true, reviewGate: false }), /Review Gate\*\*: Disabled/);
});
