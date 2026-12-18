import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cli, serveV2 } from "./v2-fixture.mjs";
import { jsonField, records, usageError } from "./support.ts";
import { filterJobs, parseJobFilters } from "../plugins/opencode/src/lib/job-filters.ts";
import { jobLabels, parseJobName, parseJobTags } from "../plugins/opencode/src/lib/job-labels.ts";
import { findJobReference, isReservedJobName, matchJobReference } from "../plugins/opencode/src/lib/jobs.ts";

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
const JOBS = [
  { id: "task-a1", type: "task", status: "completed", createdAt: at(1), updatedAt: at(9), name: "nightly", tags: ["ci", "db"] },
  { id: "review-b2", type: "review", status: "failed", createdAt: at(2), updatedAt: at(3) },
  { id: "task-c3", type: "task", status: "failed", createdAt: at(4), updatedAt: at(5), name: "nightly", tags: ["ci"] },
  { id: "task-d4", type: "task", status: "running", createdAt: at(6), updatedAt: at(6) },
  { id: "fanout-e5", type: "fanout", status: "cancelled", createdAt: at(7), updatedAt: at(8) },
];
const ref = (reference: string): string | null => matchJobReference(JOBS, reference).job?.id ?? null;

describe("job references", () => {
  it("name the newest match by start time", () => {
    assert.equal(ref("last"), "fanout-e5");
    assert.equal(ref("@last"), "fanout-e5");
    assert.equal(ref("@latest"), "fanout-e5");
    assert.equal(ref("@failed"), "task-c3");
    assert.equal(ref("@running"), "task-d4");
    assert.equal(ref("@completed"), "task-a1");
    assert.equal(ref("@cancelled"), "fanout-e5");
    assert.equal(ref("@latest-task"), "task-d4");
    assert.equal(ref("@latest-review"), "review-b2");
    assert.equal(ref("@nightly"), "task-c3");
  });

  it("keep IDs and prefixes, and never call a symbolic reference ambiguous", () => {
    assert.equal(ref("task-a1"), "task-a1");
    assert.equal(ref("review"), "review-b2");
    assert.deepEqual(matchJobReference(JOBS, "task-"), { job: null, ambiguous: true });
    assert.deepEqual(matchJobReference(JOBS, "@latest-best-of"), { job: null, ambiguous: false });
    assert.deepEqual(matchJobReference(JOBS, "@nobody"), { job: null, ambiguous: false });
    assert.deepEqual(matchJobReference([], "last"), { job: null, ambiguous: false });
  });

  it("read the job fields through a view, as the cross-workspace lookups do", () => {
    const wrapped = JOBS.map((job) => ({ job, workspace: `/w/${job.id}` }));
    assert.equal(findJobReference(wrapped, "@failed", (entry) => entry.job).job?.workspace, "/w/task-c3");
  });
});

describe("job labels", () => {
  it("check --name and refuse the reserved words", () => {
    assert.equal(parseJobName(" nightly "), "nightly");
    assert.equal(parseJobName(undefined), undefined);
    for (const word of ["last", "latest", "failed", "running", "completed", "cancelled", "latest-task"]) {
      assert.ok(isReservedJobName(word), word);
      assert.throws(() => parseJobName(word), usageError(/reserved/));
    }
    assert.throws(() => parseJobName("two words"), usageError(/--name needs/));
  });

  it("read repeatable and comma-separated --tag values without duplicates", () => {
    assert.deepEqual(parseJobTags(["ci", "db,ci", " "]), ["ci", "db"]);
    assert.deepEqual(parseJobTags("one"), ["one"]);
    assert.equal(parseJobTags([]), undefined);
    assert.throws(() => parseJobTags(["bad tag"]), usageError(/--tag needs/));
    assert.deepEqual(jobLabels({ name: "x", tag: ["a"] }), { name: "x", tags: ["a"] });
    assert.deepEqual(jobLabels({}), {});
    assert.deepEqual(jobLabels(null), {});
  });

  it("filter jobs by exact name and by every tag", () => {
    const ids = (filters: Parameters<typeof parseJobFilters>[0]) => filterJobs(JOBS, parseJobFilters(filters)).map((job) => job.id);
    assert.deepEqual(ids({ name: "nightly" }), ["task-a1", "task-c3"]);
    assert.deepEqual(ids({ tag: ["ci", "db"] }), ["task-a1"]);
    assert.deepEqual(ids({ tag: "ci", status: "failed" }), ["task-c3"]);
    assert.deepEqual(ids({}), JOBS.map((job) => job.id));
  });
});

describe("labels and references through the CLI", () => {
  it("task stores --name and --tag; status, result and wait resolve @<name>, last and @latest-<type>", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl);
    const started = await run("task", "--background", "--name", "nightly", "--tag", "ci", "--tag", "db,fast", "Reply with the final output");
    assert.equal(started.exitCode, 0, started.stderr);
    const id = /background: (\S+)/.exec(started.stdout)?.[1];
    assert.ok(id, started.stdout);

    const waited = await run("wait-and-result", "@nightly", "--max-wait", "10");
    assert.equal(waited.exitCode, 0, waited.stderr);

    for (const reference of ["@nightly", "last", "@latest-task", "@completed"]) {
      const shown = await run("status", reference, "--json");
      assert.equal(shown.exitCode, 0, `${reference}: ${shown.stderr}`);
      assert.equal(jsonField(shown.stdout, "job", "id"), id, reference);
    }
    const view = await run("status", "@nightly", "--json");
    assert.equal(jsonField(view.stdout, "job", "name"), "nightly");
    assert.deepEqual(jsonField(view.stdout, "job", "tags"), ["ci", "db", "fast"]);

    const tagged = await run("status", "--all", "--tag", "db", "--json");
    assert.equal(tagged.exitCode, 0, tagged.stderr);
    assert.deepEqual(records(jsonField(tagged.stdout, "recent")).map((job) => job["id"]), [id]);
    const none = await run("status", "--all", "--name", "other", "--json");
    assert.deepEqual(jsonField(none.stdout, "recent"), []);

    const missing = await run("status", "@failed", "--json");
    assert.equal(missing.exitCode, 4);
    const reserved = await run("task", "--name", "failed", "Reply");
    assert.equal(reserved.exitCode, 3);
    assert.match(reserved.stderr, /reserved/);
  });
});
