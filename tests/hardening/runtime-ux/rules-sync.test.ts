import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BLOCK_END, BLOCK_START, collectRules, expandRules, hasBlock, mergeBlock, removeBlock, renderBlock,
} from "../../../plugins/opencode/src/lib/rules-sync.ts";
import { tmp } from "./helpers.ts";

const write = (dir: string, name: string, text: string): string => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

describe("expandRules", () => {
  it("replaces an @import line with the file, trimmed at the end", (t) => {
    const ws = tmp(t, "rules");
    write(ws, "extra.md", "extra rule\n\n");
    const file = write(ws, "CLAUDE.md", "head\n@extra.md\ntail");
    assert.equal(expandRules(file, ws), "head\nextra rule\ntail");
  });

  it("removes a byte order mark", (t) => {
    const ws = tmp(t, "rules-bom");
    const file = write(ws, "CLAUDE.md", "\uFEFFrule");
    assert.equal(expandRules(file, ws), "rule");
  });

  it("keeps CRLF text as lines joined by LF", (t) => {
    const ws = tmp(t, "rules-crlf");
    const file = write(ws, "CLAUDE.md", "a\r\nb\r\n");
    assert.equal(expandRules(file, ws), "a\nb\n");
  });

  it("keeps an import line that points outside the workspace, to a missing file or to a folder", (t) => {
    const ws = tmp(t, "rules-keep");
    const outside = tmp(t, "rules-outside");
    write(outside, "o.md", "outside");
    fs.mkdirSync(path.join(ws, "dir"));
    const file = write(ws, "CLAUDE.md", `@${path.join(outside, "o.md").replace(/\\/g, "/")}\n@missing.md\n@dir`);
    assert.equal(expandRules(file, ws).split("\n").length, 3);
    assert.ok(expandRules(file, ws).includes("@missing.md"));
    assert.ok(!expandRules(file, ws).includes("outside\n"));
  });

  it("does not expand imports inside a fenced code block, with backticks or tildes", (t) => {
    const ws = tmp(t, "rules-fence");
    write(ws, "x.md", "X");
    const file = write(ws, "CLAUDE.md", "```\n@x.md\n```\n~~~\n@x.md\n~~~\n@x.md");
    const lines = expandRules(file, ws).split("\n");
    assert.deepEqual(lines, ["```", "@x.md", "```", "~~~", "@x.md", "~~~", "X"]);
  });

  it("keeps a line that has text after the import path", (t) => {
    const ws = tmp(t, "rules-text");
    write(ws, "x.md", "X");
    const file = write(ws, "CLAUDE.md", "@x.md and more\n@x.md  ");
    assert.deepEqual(expandRules(file, ws).split("\n"), ["@x.md and more", "X"]);
  });

  it("keeps the import line of a cycle, including a file that imports itself", (t) => {
    const ws = tmp(t, "rules-cycle");
    write(ws, "a.md", "A\n@b.md");
    write(ws, "b.md", "B\n@a.md");
    const self = write(ws, "self.md", "S\n@self.md");
    assert.equal(expandRules(path.join(ws, "a.md"), ws), "A\nB\n@a.md");
    assert.equal(expandRules(self, ws), "S\n@self.md");
  });

  it("stops after five levels of imports and keeps the next line", (t) => {
    const ws = tmp(t, "rules-depth");
    for (let level = 0; level <= 7; level++) write(ws, `l${level}.md`, `L${level}\n@l${level + 1}.md`);
    const text = expandRules(path.join(ws, "l0.md"), ws);
    assert.deepEqual(text.split("\n"), ["L0", "L1", "L2", "L3", "L4", "L5", "@l6.md"]);
  });

  it("leaves out an import of a skipped file such as the sync target", (t) => {
    const ws = tmp(t, "rules-skip");
    const target = write(ws, "AGENTS.md", "target");
    const file = write(ws, "CLAUDE.md", "a\n@AGENTS.md\nb");
    assert.equal(expandRules(file, ws, { skip: [fs.realpathSync.native(target)] }), "a\nb");
  });

  it("resolves an import relative to the importing file", (t) => {
    const ws = tmp(t, "rules-rel");
    write(ws, ".claude/sub/inner.md", "inner");
    const file = write(ws, ".claude/CLAUDE.md", "@sub/inner.md");
    assert.equal(expandRules(file, ws), "inner");
  });
});

describe("collectRules", () => {
  it("reads the default sources that exist, in order, with display names", (t) => {
    const ws = tmp(t, "collect");
    write(ws, "CLAUDE.md", "root rule\n");
    write(ws, ".claude/CLAUDE.md", "nested rule");
    assert.deepEqual(collectRules(ws), [
      { source: "CLAUDE.md", text: "root rule" },
      { source: ".claude/CLAUDE.md", text: "nested rule" },
    ]);
  });

  it("returns none when no source exists or every source is blank", (t) => {
    const ws = tmp(t, "collect-none");
    assert.deepEqual(collectRules(ws), []);
    write(ws, "CLAUDE.md", "  \n\n");
    assert.deepEqual(collectRules(ws), []);
  });

  it("ignores a source that is a folder", (t) => {
    const ws = tmp(t, "collect-dir");
    fs.mkdirSync(path.join(ws, "CLAUDE.md"));
    assert.deepEqual(collectRules(ws), []);
  });

  it("leaves out the target itself, so AGENTS.md never copies into itself", (t) => {
    const ws = tmp(t, "collect-target");
    const target = write(ws, "AGENTS.md", "agents");
    write(ws, "CLAUDE.md", "claude");
    assert.deepEqual(collectRules(ws, ["AGENTS.md", "CLAUDE.md"], target), [{ source: "CLAUDE.md", text: "claude" }]);
  });

  it("uses custom sources", (t) => {
    const ws = tmp(t, "collect-custom");
    write(ws, "docs/rules.md", "custom");
    assert.deepEqual(collectRules(ws, ["docs/rules.md", "missing.md"]), [{ source: "docs/rules.md", text: "custom" }]);
  });
});

describe("managed block", () => {
  const rules = [{ source: "CLAUDE.md", text: "rule one" }, { source: "docs/x.md", text: "rule two" }];

  it("renders start, one section per source, and end", () => {
    const block = renderBlock(rules);
    assert.equal(block, `${BLOCK_START}\n\n<!-- source: CLAUDE.md -->\n\nrule one\n\n<!-- source: docs/x.md -->\n\nrule two\n\n${BLOCK_END}\n`);
    assert.ok(hasBlock(block));
  });

  it("merge into a missing or blank file gives the block alone", () => {
    const block = renderBlock(rules);
    assert.equal(mergeBlock(null, block), block);
    assert.equal(mergeBlock("  \n", block), block);
  });

  it("merge appends after one blank line and keeps the user's text", () => {
    const block = renderBlock(rules);
    const merged = mergeBlock("# My rules\n\nkeep me\n\n\n", block);
    assert.equal(merged, `# My rules\n\nkeep me\n\n${block}`);
  });

  it("merge replaces an existing block in place and is idempotent", () => {
    const first = mergeBlock("before\n", renderBlock(rules));
    const updated = mergeBlock(`${first}\nafter\n`, renderBlock([{ source: "CLAUDE.md", text: "new" }]));
    assert.match(updated, /^before\n\n/);
    assert.match(updated, /new/);
    assert.ok(!updated.includes("rule one"));
    assert.ok(updated.endsWith("after\n"));
    assert.equal(mergeBlock(updated, renderBlock([{ source: "CLAUDE.md", text: "new" }])), updated);
  });

  it("merge writes the block with the line ending of the file", () => {
    const merged = mergeBlock("a\r\nb\r\n", renderBlock(rules));
    assert.ok(!/[^\r]\n/.test(merged), "every LF follows a CR");
    assert.ok(hasBlock(merged));
  });

  it("merge keeps replacement characters like $& in rule text as written", () => {
    const merged = mergeBlock(mergeBlock("x\n", renderBlock(rules)), renderBlock([{ source: "a", text: "cost $& $1 $'" }]));
    assert.ok(merged.includes("cost $& $1 $'"));
  });

  it("remove drops the block and keeps the rest with its line ending", () => {
    const merged = mergeBlock("keep\n", renderBlock(rules));
    assert.equal(removeBlock(merged), "keep\n");
    assert.equal(removeBlock("a\r\nb\r\n" + "\r\n" + renderBlock(rules).replace(/\n/g, "\r\n")), "a\r\nb\r\n");
  });

  it("remove returns an empty string when only the block was there, and the text when there is no block", () => {
    assert.equal(removeBlock(renderBlock(rules)), "");
    assert.equal(removeBlock("plain\n"), "plain\n");
    assert.equal(hasBlock("plain"), false);
  });
});
