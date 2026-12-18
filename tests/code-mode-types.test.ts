import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import ts from "typescript";
import * as api from "../plugins/opencode/src/api.ts";

const DECLARATIONS = path.resolve("plugins/opencode/dist/api.d.ts");

function declarations(): string {
  if (!fs.existsSync(DECLARATIONS)) throw new Error(`${DECLARATIONS} is missing. Run "npm run build" first.`);
  return fs.readFileSync(DECLARATIONS, "utf8");
}

/** Every node of a parsed file. */
function nodes(node: ts.Node, file: ts.SourceFile): ts.Node[] {
  return [node, ...node.getChildren(file).flatMap((child) => nodes(child, file))];
}

it("dist/api.d.ts is self-contained: no any, no import, no Effect type", () => {
  const text = declarations();
  const file = ts.createSourceFile("api.d.ts", text, ts.ScriptTarget.Latest, true);
  const all = nodes(file, file);
  assert.deepEqual(all.filter((node) => node.kind === ts.SyntaxKind.AnyKeyword).map((node) => node.parent.getText(file)), []);
  assert.deepEqual(all.filter((node) => ts.isImportDeclaration(node) || ts.isImportTypeNode(node) || ts.isImportEqualsDeclaration(node)).length, 0);
  assert.doesNotMatch(text, /\bEffect\b|["']effect["']/);
});

it("dist/api.d.ts declares every function and class the API module exports, and type-checks alone", () => {
  const text = declarations();
  const declared = [...text.matchAll(/^export declare (?:function|class) (\w+)/gm)].map((match) => match[1]).sort();
  assert.deepEqual(declared, Object.keys(api).sort());
  const program = ts.createProgram([DECLARATIONS], { strict: true, noEmit: true, types: ["node"], lib: ["lib.es2024.d.ts"], skipLibCheck: false });
  const problems = ts.getPreEmitDiagnostics(program).filter((diagnostic) => diagnostic.file?.fileName.endsWith("api.d.ts"));
  assert.deepEqual(problems.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
});
