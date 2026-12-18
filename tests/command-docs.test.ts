// The slash-command docs must match the companion CLI and the live E2E suite.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { COMMANDS } from "../plugins/opencode/src/lib/commands.ts";

const COMMANDS_DIR = path.resolve("plugins/opencode/commands");
const LIVE_DIR = path.resolve("tests/hardening/live-e2e");
const RUN_LINE = /run\.sh"\s+([a-z][a-z-]*)/g;

const docs = fs.readdirSync(COMMANDS_DIR).filter((name) => name.endsWith(".md")).map((name) => ({
  name: name.replace(/\.md$/, ""),
  text: fs.readFileSync(path.join(COMMANDS_DIR, name), "utf8"),
}));
const liveSource = fs.readdirSync(LIVE_DIR).filter((name) => name.endsWith(".test.ts"))
  .map((name) => fs.readFileSync(path.join(LIVE_DIR, name), "utf8")).join("\n");

const subcommandsOf = (text: string): string[] => [...text.matchAll(RUN_LINE)].map((match) => match[1] ?? "");
const frontmatter = (text: string): string => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";

describe("slash-command docs", () => {
  it("has a frontmatter description for every command", () => {
    for (const doc of docs) {
      const head = frontmatter(doc.text);
      assert.match(head, /^description: \S/m, `${doc.name} has a description`);
    }
  });

  it("calls only subcommands the companion has", () => {
    const known = new Set<string>(COMMANDS);
    for (const doc of docs) {
      for (const sub of subcommandsOf(doc.text)) assert.ok(known.has(sub), `${doc.name} calls unknown subcommand "${sub}"`);
    }
  });

  it("is exercised by the live suite: every subcommand a command calls appears in a live test", () => {
    for (const doc of docs) {
      for (const sub of subcommandsOf(doc.text)) {
        assert.match(liveSource, new RegExp(`\\["${sub}"`), `${doc.name} calls "${sub}", which no live test runs`);
      }
    }
  });

  it("names a live test for status and ship-task", () => {
    assert.match(liveSource, /ship-task flow/);
    assert.match(liveSource, /\["status", "--status", "finished"\]/);
  });

});
