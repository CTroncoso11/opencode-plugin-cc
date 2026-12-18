import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { cleanupTmpDir, createTmpDir } from "../../helpers.mjs";
import type { ReportJob } from "../../../plugins/opencode/src/core/domain/report.ts";
import "../../../plugins/opencode/src/lib/report-sections/safety.ts";
import { listReportSections } from "../../../plugins/opencode/src/lib/render.ts";

const section = (id: string) => {
  const found = listReportSections().find((s) => s.id === id);
  assert.ok(found, id);
  return found;
};

const WT = { path: "/data/wt/j1", branch: "opencode/j1", base: "b" };
const isolation = (fields: Partial<NonNullable<ReportJob["isolation"]>> = {}): NonNullable<ReportJob["isolation"]> =>
  ({ state: "pending", files: ["a.ts"], stat: null, tree: "t", patchFile: null, at: "2026-01-01T00:00:00.000Z", ...fields });

describe("edit-rules section", () => {
  const edit = section("edit-rules");

  it("is empty without rules or violations", () => {
    assert.equal(edit.render({ id: "j" }), null);
    assert.equal(edit.summary?.({ id: "j" }), null);
    assert.equal(edit.render({ id: "j", editRules: { allow: [], allowProtected: false, rules: [] }, editViolations: [] }), null);
  });

  it("lists allowed paths, allowed protected paths and violations", () => {
    const job: ReportJob = { id: "j", editRules: { allow: ["src/", "docs/"], allowProtected: true, rules: [] }, editViolations: ["x.ts", "y.ts"] };
    assert.equal(edit.render(job), [
      "### Edit Rules", "",
      "- **Allowed paths**: src/, docs/",
      "- **Protected paths**: edits allowed (--allow-protected)",
      "- **Warning**: files changed outside the edit rules (shell commands are not limited by them): x.ts, y.ts",
    ].join("\n"));
    assert.ok(String(edit.summary?.(job)).includes("- **Allowed paths**: src/, docs/"));
  });

  it("shows just a warning when only violations exist", () => {
    assert.match(String(edit.render({ id: "j", editViolations: ["z"] })), /### Edit Rules\n\n- \*\*Warning\*\*/);
  });
});

describe("isolation section", () => {
  const iso = section("isolation");

  it("is empty for a job that ran in the workspace", () => {
    assert.equal(iso.render({ id: "j" }), null);
    assert.equal(iso.summary?.({ id: "j" }), null);
  });

  it("treats a worktree without a record as pending with next steps", () => {
    const text = String(iso.render({ id: "j1", worktree: WT }));
    assert.match(text, /- \*\*State\*\*: pending/);
    assert.match(text, /Next: `apply j1`.*`discard j1`/);
    assert.match(String(iso.summary?.({ id: "j1", worktree: WT })), /- \*\*Isolated Worktree\*\*: pending, branch opencode\/j1\n- \*\*Next\*\*: `apply j1`/);
  });

  it("asks for a review before applying the worktree of a job that failed or was cancelled", () => {
    for (const status of ["failed", "cancelled"]) {
      assert.match(String(iso.render({ id: "j1", status, worktree: WT })), new RegExp(`Next: the job ${status}, so review the changes before you apply them\\. \`apply j1\``));
      assert.match(String(iso.summary?.({ id: "j1", status, worktree: WT })), /- \*\*Next\*\*: the job .*, so review the changes/);
    }
    assert.match(String(iso.render({ id: "j1", status: "completed", worktree: WT })), /\nNext: `apply j1`/);
  });

  it("embeds the saved patch of a pending job, truncated at 150 lines", (t) => {
    const dir = createTmpDir("hard-report");
    t.after(() => cleanupTmpDir(dir));
    const patchFile = path.join(dir, "j1.patch");
    fs.writeFileSync(patchFile, Array.from({ length: 160 }, (_, i) => `+line ${i}`).join("\n") + "\n\n");
    const text = String(iso.render({ id: "j1", worktree: WT, isolation: isolation({ patchFile }) }));
    assert.match(text, /- \*\*Patch\*\*: .*j1\.patch/);
    assert.match(text, /```diff\n\+line 0\n/);
    assert.ok(text.includes("+line 149\n```"));
    assert.ok(!text.includes("+line 150"));
    assert.ok(text.includes("(10 more lines in the patch file)"));

    fs.writeFileSync(patchFile, "+only\n");
    const short = String(iso.render({ id: "j1", worktree: WT, isolation: isolation({ patchFile }) }));
    assert.ok(!short.includes("more lines"));
  });

  it("says when a pending job changed nothing, and survives a missing patch file", () => {
    const empty = String(iso.render({ id: "j1", worktree: WT, isolation: isolation({ files: [] }) }));
    assert.ok(empty.includes("The job changed no files in its worktree."));
    const missing = String(iso.render({ id: "j1", worktree: WT, isolation: isolation({ patchFile: "/does/not/exist.patch" }) }));
    assert.ok(!missing.includes("```diff"));
    assert.ok(!missing.includes("changed no files"));
  });

  it("omits the patch and next steps once the job was handled", () => {
    for (const state of ["applied", "discarded", "undone"] as const) {
      const text = String(iso.render({ id: "j1", worktree: WT, isolation: isolation({ state, patchFile: "/p" }) }));
      assert.match(text, new RegExp(`- \\*\\*State\\*\\*: ${state}`));
      assert.ok(!text.includes("Next:") && !text.includes("```diff"));
      const summary = String(iso.summary?.({ id: "j1", worktree: WT, isolation: isolation({ state, patchFile: "/p" }) }));
      assert.equal(summary, `- **Isolated Worktree**: ${state}, 1 file(s) changed, branch opencode/j1 (patch: /p)`);
    }
  });
});

describe("undo section", () => {
  const undo = section("undo");

  it("is empty for a job that was not undone", () => {
    assert.equal(undo.render({ id: "j" }), null);
    assert.equal(undo.summary?.({ id: "j" }), null);
  });

  it("lists reverted and skipped files", () => {
    const job: ReportJob = { id: "j", undone: { at: "T", files: ["a", "b"], skipped: ["c"] } };
    assert.equal(undo.render(job), "### Undone\n\nReverted 2 file(s) at T: a, b.\nLeft alone (changed while the job ran, but not by OpenCode): c.");
    assert.equal(undo.summary?.(job), "- **Undone**: 2 file(s) at T");
  });

  it("handles a record without file lists", () => {
    const job: ReportJob = { id: "j", undone: { at: "T" } };
    assert.equal(undo.render(job), "### Undone\n\nReverted 0 file(s) at T.");
    assert.equal(undo.summary?.(job), "- **Undone**: 0 file(s) at T");
  });
});
