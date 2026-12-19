import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createdAt, formatDiffStat, patchLines, toolChangedFiles, toolChanges, turnRange, type SessionDiffClient } from "../../../plugins/opencode/src/lib/session-changes.ts";
import { jobChanges, sessionDiffChanges } from "../../promise-api/worktrees.ts";
import { snapshotWorktree } from "../../promise-api/git.ts";
import { tmp } from "./helpers.ts";

const tool = (name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}, status = "completed") =>
  ({ type: "tool", name, state: { status, input, ...extra } });
const assistant = (created: number, ...content: unknown[]) => ({ id: `a${created}`, type: "assistant", time: { created }, content });
const user = (id: string, created: number) => ({ id, type: "user", time: { created } });

describe("patchLines", () => {
  it("counts added and removed lines inside hunks only", () => {
    const patch = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", " keep", "-old", "+new"].join("\n");
    assert.equal(patchLines(patch), 2);
  });

  it("does not count headers of a second file as lines", () => {
    const patch = ["@@ -1 +1 @@", "-a", "+b", "--- a/y", "+++ b/y", "@@ -1 +1 @@", "-c", "+d"].join("\n");
    assert.equal(patchLines(patch), 4);
  });

  it("handles CRLF, Index lines and ===== separators", () => {
    assert.equal(patchLines("Index: f\r\n=====\r\n--- f\r\n+++ f\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n"), 2);
  });

  it("is 0 for text without hunks or non-text input", () => {
    assert.equal(patchLines("+ not in a hunk"), 0);
    assert.equal(patchLines(undefined), 0);
    assert.equal(patchLines(""), 0);
  });
});

describe("formatDiffStat", () => {
  it("aligns the names and totals insertions and deletions", () => {
    const text = formatDiffStat([{ file: "a.ts", additions: 3, deletions: 1 }, { file: "long/name.ts", additions: 1 }]);
    assert.equal(text, [" a.ts         | +3 -1", " long/name.ts | +1 -0", " 2 files changed, 4 insertions(+), 1 deletion(-)"].join("\n"));
  });

  it("uses singular forms and omits zero totals", () => {
    assert.equal(formatDiffStat([{ file: "a", additions: 1, deletions: 0 }]), " a | +1 -0\n 1 file changed, 1 insertion(+)");
    assert.equal(formatDiffStat([{ file: "a", deletions: 2 }]), " a | +0 -2\n 1 file changed, 2 deletions(-)");
    assert.equal(formatDiffStat([{ file: "a" }]), " a | +0 -0\n 1 file changed");
  });
});

describe("createdAt and turnRange", () => {
  it("createdAt is 0 when the time is missing or not a number", () => {
    assert.equal(createdAt({ time: { created: 5 } }), 5);
    assert.equal(createdAt({ time: { created: "5" } }), 0);
    assert.equal(createdAt(null), 0);
    assert.equal(createdAt({}), 0);
  });

  it("turnRange is the oldest and newest user turn, whatever the order", () => {
    assert.deepEqual(turnRange([user("u3", 30), assistant(15), user("u1", 10), user("u2", 20)]), { from: "u1", to: "u3" });
  });

  it("one user turn gives the same ID twice", () => {
    assert.deepEqual(turnRange([user("only", 1)]), { from: "only", to: "only" });
  });

  it("is null without user turns and ignores user messages without an ID", () => {
    assert.equal(turnRange([]), null);
    assert.equal(turnRange([assistant(1), { type: "user", time: { created: 1 } }, { type: "user", id: "", time: {} }]), null);
  });
});

describe("toolChanges", () => {
  it("counts the lines of write, edit and multiedit calls, keyed by first change order", () => {
    const messages = [
      assistant(2, tool("edit", { filePath: "/w/b.ts", oldString: "a\nb", newString: "c" })),
      assistant(1, tool("write", { path: "/w/a.ts", content: "x\ny\nz\n" })),
      assistant(3, tool("multiedit", { file_path: "/w/a.ts", newString: "q" })),
    ];
    assert.deepEqual(toolChanges(messages, "/w"), { files: ["a.ts", "b.ts"], stat: null, lines: 3 + 3 + 1 });
  });

  it("reads files and patches from the tool metadata", () => {
    const patch = "@@ -1 +1 @@\n-a\n+b";
    const messages = [assistant(1, tool("apply_patch", {}, { metadata: { files: [{ file: "/w/m.ts", patch }, { path: "/w/n.ts" }] } }))];
    assert.deepEqual(toolChanges(messages, "/w"), { files: ["m.ts", "n.ts"], stat: null, lines: 2 });
  });

  it("reads *** Add/Update/Delete File headers of a patch text and puts its lines on the first file", () => {
    const text = "*** Begin Patch\n*** Add File: one.ts\n+x\n*** Update File: two.ts\n@@ -1 +1 @@\n-a\n+b\n*** End Patch";
    for (const key of ["patch", "patchText", "input"]) {
      const result = toolChanges([assistant(1, tool("patch", { [key]: text }))]);
      assert.deepEqual(result.files, ["one.ts", "two.ts"]);
      assert.equal(result.lines, 2);
    }
  });

  it("reads the tool name from the older tool field", () => {
    const part = { type: "tool", tool: "write", state: { status: "completed", input: { path: "a", content: "x" } } };
    assert.deepEqual(toolChangedFiles([assistant(1, part)]), ["a"]);
  });

  it("skips calls that did not complete, other tools, other messages and empty or non-string paths", () => {
    const messages = [
      assistant(1, tool("write", { path: "a", content: "x" }, {}, "running"), tool("read", { path: "r" }), tool("write", {}), tool("write", { path: 3 }), { type: "text", text: "hi" }),
      { id: "u", type: "user", time: { created: 2 }, content: [tool("write", { path: "u", content: "x" })] },
      { type: "assistant", time: { created: 3 }, content: "not a list" },
    ];
    assert.deepEqual(toolChanges(messages), { files: [], stat: null, lines: 0 });
  });

  it("makes absolute paths relative to the directory and keeps outside paths absolute with forward slashes", () => {
    const messages = [assistant(1,
      tool("write", { path: path.join(path.resolve("/work"), "in", "f.ts"), content: "x" }),
      tool("write", { path: "C:\\other\\o.ts", content: "x" }),
      tool("write", { path: "rel\\p.ts", content: "x" }),
    )];
    const { files } = toolChanges(messages, path.resolve("/work"));
    assert.equal(files[0], "in/f.ts");
    assert.ok(files.includes("rel/p.ts"));
    assert.ok(files.every((file) => !file.includes("\\")));
  });

  it("does not shorten a path outside the directory with ..", () => {
    const [file] = toolChangedFiles([assistant(1, tool("write", { path: path.resolve("/elsewhere/x.ts"), content: "x" }))], path.resolve("/work"));
    assert.ok(file?.endsWith("elsewhere/x.ts"));
    assert.ok(!file?.startsWith(".."));
  });

  it("works without a directory and for no messages", () => {
    assert.deepEqual(toolChanges([]), { files: [], stat: null, lines: 0 });
  });
});

describe("sessionDiffChanges", () => {
  const messages = [user("u1", 1), assistant(2, tool("write", { path: "t.ts", content: "a\nb" })), user("u2", 3)];
  const base = {
    getMessagePage: async () => ({ data: messages, cursor: { next: null } }),
  };

  function client(diff: SessionDiffClient["getSessionDiff"]): { client: SessionDiffClient; calls: Array<{ id: string; from: string; to: string }> } {
    const calls: Array<{ id: string; from: string; to: string }> = [];
    return {
      calls,
      client: { ...base, getSessionDiff: async (id, range) => { calls.push({ id, ...range }); return diff(id, range); } },
    };
  }

  it("uses session.diff over the user turn range", async () => {
    const { client: c, calls } = client(async () => [{ file: "x.ts", additions: 2, deletions: 1 }, { file: "", additions: 9 }, { additions: 1 }, "junk"]);
    const changes = await sessionDiffChanges(c, "s1", { messages });
    assert.deepEqual(calls, [{ id: "s1", from: "u1", to: "u2" }]);
    assert.deepEqual(changes, { files: ["x.ts"], stat: " x.ts | +2 -1\n 1 file changed, 2 insertions(+), 1 deletion(-)", lines: 3, source: "session" });
  });

  it("falls back to the tool calls when session.diff is empty, not a list or fails", async () => {
    for (const diff of [async () => [], async () => ({ nope: 1 }), async () => { throw new Error("no git"); }] as const) {
      const changes = await sessionDiffChanges(client(diff).client, "s", { messages });
      assert.deepEqual(changes, { files: ["t.ts"], stat: null, lines: 2, source: "tools" });
    }
  });

  it("uses the tool calls for a client without session.diff or a window without user turns", async () => {
    assert.equal((await sessionDiffChanges(base, "s", { messages }))?.source, "tools");
    const { client: c, calls } = client(async () => [{ file: "x", additions: 1 }]);
    const changes = await sessionDiffChanges(c, "s", { messages: [assistant(1, tool("write", { path: "w", content: "x" }))] });
    assert.deepEqual(calls, []);
    assert.deepEqual(changes?.files, ["w"]);
  });

  it("reads the messages itself, from sinceMs on, when none are given", async () => {
    const seen: unknown[] = [];
    const reading = { getMessagePage: async (_id: string, options: unknown) => { seen.push(options); return { data: messages, cursor: { next: null } }; } };
    const changes = await sessionDiffChanges(reading, "s", { sinceMs: 2 });
    assert.deepEqual(seen, [{ limit: 100 }]);
    assert.deepEqual(changes?.files, ["t.ts"]);
    assert.equal(changes?.lines, 2);
  });

  it("is null when the messages cannot be read", async () => {
    const failing = { getMessagePage: async () => { throw new Error("down"); } };
    assert.equal(await sessionDiffChanges(failing, "s"), null);
  });
});

describe("jobChanges", () => {
  const messages = [assistant(1, tool("write", { path: "t.ts", content: "x" }))];
  const client = { getMessagePage: async () => ({ data: messages, cursor: { next: null } }) };

  it("is null without a snapshot, client or session", async () => {
    assert.equal(await jobChanges({ directory: "/d" }), null);
    assert.equal(await jobChanges({ directory: "/d", client }), null);
    assert.equal(await jobChanges({ directory: "/d", sessionId: "s" }), null);
  });

  it("asks the session outside git", async () => {
    const changes = await jobChanges({ directory: "/d", client, sessionId: "s", messages });
    assert.equal(changes?.source, "tools");
    assert.deepEqual(changes?.files, ["t.ts"]);
  });

  it("asks git when there is a snapshot, and is null when git cannot tell", async (t) => {
    const dir = tmp(t, "diff-git");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "init");
    const before = await snapshotWorktree(dir);
    assert.ok(before);
    fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "new\n");
    const changes = await jobChanges({ directory: dir, before, client, sessionId: "s" });
    assert.equal(changes?.source, "git");
    assert.deepEqual([...(changes?.files ?? [])].sort(), ["a.txt", "b.txt"]);
    assert.equal(await jobChanges({ directory: tmp(t, "not-git"), before: "deadbeef" }), null);
  });
});
