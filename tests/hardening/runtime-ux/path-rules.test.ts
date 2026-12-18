import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { expandPathGlob } from "../../../plugins/opencode/src/lib/path-rules.ts";
import { tmp } from "./helpers.ts";

describe("expandPathGlob against the workspace", () => {
  it("a name that is a folder under the root covers everything under it", (t) => {
    const root = tmp(t, "glob-root");
    fs.mkdirSync(path.join(root, "docs"));
    assert.deepEqual(expandPathGlob("docs", root), ["docs/*", "*/docs/*"]);
  });

  it("a name that is a file stays a plain name", (t) => {
    const root = tmp(t, "glob-file");
    fs.writeFileSync(path.join(root, "docs"), "x");
    assert.deepEqual(expandPathGlob("docs", root), ["docs", "*/docs"]);
  });

  it("a name that does not exist stays a plain name", (t) => {
    const root = tmp(t, "glob-missing");
    assert.deepEqual(expandPathGlob("missing", root), ["missing", "*/missing"]);
    assert.deepEqual(expandPathGlob("./missing", root), ["missing"]);
  });

});
