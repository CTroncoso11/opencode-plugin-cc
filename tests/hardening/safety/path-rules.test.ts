import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { cleanupTmpDir, createTmpDir } from "../../helpers.mjs";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import {
  DEFAULT_PROTECTED_PATHS, editAllowed, editRulesFor, expandPathGlob, isPermissionRule, normalizePathGlob, permissionRules, protectedGlobs,
  replaceRules, wildcardMatch, type PermissionRule,
} from "../../../plugins/opencode/src/lib/path-rules.ts";

const rule = (resource: string, effect: PermissionRule["effect"], action = "edit"): PermissionRule => ({ action, resource, effect });

describe("permission rule values", () => {
  it("accepts well-formed rules only", () => {
    assert.equal(isPermissionRule(rule("*", "deny")), true);
    assert.equal(isPermissionRule(rule("*", "ask")), true);
    for (const bad of [null, "x", 1, {}, { action: "edit", resource: "*" }, { action: "edit", resource: "*", effect: "block" }, { action: 1, resource: "*", effect: "allow" }, { action: "edit", resource: 2, effect: "allow" }]) {
      assert.equal(isPermissionRule(bad), false, JSON.stringify(bad));
    }
  });

  it("keeps the valid rules of a stored value", () => {
    assert.deepEqual(permissionRules([rule("a", "allow"), { nope: 1 }, null]), [rule("a", "allow")]);
    assert.deepEqual(permissionRules("x"), []);
    assert.deepEqual(permissionRules(undefined), []);
  });
});

describe("wildcardMatch", () => {
  it("treats regex characters literally", () => {
    assert.equal(wildcardMatch("a+b(1).ts", "a+b(1).ts"), true);
    assert.equal(wildcardMatch("a+b", "aab"), false);
    assert.equal(wildcardMatch("[x]", "x"), false);
    assert.equal(wildcardMatch("[x]", "[x]"), true);
    assert.equal(wildcardMatch("a|b", "a"), false);
    assert.equal(wildcardMatch("^a$", "a"), false);
    assert.equal(wildcardMatch("a\\b", "a\\b"), true);
  });

  it("lets * cross folders and newlines, and ? match exactly one character", () => {
    assert.equal(wildcardMatch("*", "a/b/c"), true);
    assert.equal(wildcardMatch("a*c", "a\nc"), true);
    assert.equal(wildcardMatch("a?c", "ac"), false);
    assert.equal(wildcardMatch("a?c", "a/c"), true);
    assert.equal(wildcardMatch("", ""), true);
    assert.equal(wildcardMatch("", "a"), false);
  });
});

describe("normalizePathGlob", () => {
  const usage = (error: unknown): boolean => error instanceof CompanionError && error.exitCode === EXIT.USAGE;
  const workspace = path.resolve("/repo");

  it("converts separators, strips ./ and duplicate slashes", () => {
    assert.equal(normalizePathGlob("src\\lib\\a.ts"), "src/lib/a.ts");
    assert.equal(normalizePathGlob("./././src//lib///"), "src/lib/");
    assert.equal(normalizePathGlob("  src  "), "src");
  });

  it("keeps a ./ anchor only on a single name", () => {
    assert.equal(normalizePathGlob("./README.md"), "./README.md");
    assert.equal(normalizePathGlob("./docs/"), "./docs/");
    assert.equal(normalizePathGlob("./src/a.ts"), "src/a.ts");
  });

  it("maps an empty relative result to everything", () => {
    assert.equal(normalizePathGlob("./"), "*");
    assert.equal(normalizePathGlob("."), ".");
    assert.equal(normalizePathGlob(workspace, workspace), "*");
  });

  it("makes absolute paths inside the workspace relative and anchored", () => {
    assert.equal(normalizePathGlob(path.join(workspace, "docs") + "/", workspace), "./docs/");
    assert.equal(normalizePathGlob(path.join(workspace, "a", "b.ts"), workspace), "a/b.ts");
  });

  it("rejects empty, outside, parent and absolute-without-workspace paths", () => {
    for (const bad of ["", "   "]) assert.throws(() => normalizePathGlob(bad), usage);
    assert.throws(() => normalizePathGlob(undefined as unknown as string), /empty/);
    assert.throws(() => normalizePathGlob("a/../b"), /must not contain/);
    assert.throws(() => normalizePathGlob("..\\x"), /must not contain/);
    assert.throws(() => normalizePathGlob("/etc/passwd"), /relative to the workspace/);
    assert.throws(() => normalizePathGlob("C:/Windows"), /relative to the workspace/);
    assert.throws(() => normalizePathGlob(path.resolve("/other/x"), workspace), /outside the workspace/);
    assert.throws(() => normalizePathGlob(path.resolve("/repo-sibling/x"), workspace), /outside the workspace/);
  });

  it("allows names that merely start with two dots", () => {
    assert.equal(normalizePathGlob("..hidden"), "..hidden");
  });
});

describe("expandPathGlob", () => {
  it("expands everything to *", () => {
    for (const glob of ["**", "./", "/", ""]) assert.deepEqual(expandPathGlob(glob), ["*"], glob);
  });

  it("expands folders, deep wildcards and any-depth names", () => {
    assert.deepEqual(expandPathGlob("src/**/lib/**/x.ts"), ["src/lib/x.ts", "src/lib/*/x.ts", "src/*/lib/x.ts", "src/*/lib/*/x.ts"]);
    assert.deepEqual(expandPathGlob("**/x.ts"), ["x.ts", "*/x.ts"]);
    assert.deepEqual(expandPathGlob("**/*.ts"), ["*.ts", "*/*.ts"]);
    assert.deepEqual(expandPathGlob("a/b**c"), ["a/b*c"]);
    assert.deepEqual(expandPathGlob("name"), ["name", "*/name"]);
    assert.deepEqual(expandPathGlob("*.md"), ["*.md"]);
    assert.deepEqual(expandPathGlob("?x"), ["?x", "*/?x"]);
    assert.deepEqual(expandPathGlob("./name"), ["name"]);
    assert.deepEqual(expandPathGlob("a/b"), ["a/b"]);
  });

  it("treats an existing folder under root as everything below it", (t) => {
    const root = createTmpDir("hard-rules");
    t.after(() => cleanupTmpDir(root));
    fs.mkdirSync(path.join(root, "docs", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "file.txt"), "x");
    assert.deepEqual(expandPathGlob("docs/deep", root), ["docs/deep/*"]);
    assert.deepEqual(expandPathGlob("file.txt", root), ["file.txt", "*/file.txt"]);
    assert.deepEqual(expandPathGlob("missing", root), ["missing", "*/missing"]);
    assert.deepEqual(expandPathGlob("do*", root), ["do*", "*/do*"]);
    assert.deepEqual(expandPathGlob("docs", undefined), ["docs", "*/docs"]);
  });
});

describe("protectedGlobs", () => {
  it("returns the defaults, adds configured entries once, removes negated ones", () => {
    assert.deepEqual(protectedGlobs(), [...DEFAULT_PROTECTED_PATHS]);
    const globs = protectedGlobs(["keys/", "keys/", "!.env*", "! go.sum", "!not-a-default"]);
    assert.equal(globs.filter((g) => g === "keys/").length, 1);
    assert.ok(!globs.includes(".env*"));
    assert.ok(!globs.includes("go.sum"));
    assert.ok(globs.includes("yarn.lock"));
  });

  it("is frozen defaults: protectedGlobs never mutates them", () => {
    protectedGlobs(["x", "!yarn.lock"]);
    assert.ok(DEFAULT_PROTECTED_PATHS.includes("yarn.lock"));
    assert.ok(Object.isFrozen(DEFAULT_PROTECTED_PATHS));
  });
});

describe("editRulesFor and editAllowed", () => {
  it("protects the defaults at any depth, in any case of nesting, but not look-alikes", () => {
    const { rules } = editRulesFor({});
    for (const file of [".env", "a/b/.env.production", "package-lock.json", "x/y/Cargo.lock", "migrations/001.sql", "svc/migrations/001.sql", "app/db/migrate/1.rb", "db/migrate/1.rb"]) {
      assert.equal(editAllowed(file, rules), false, file);
    }
    for (const file of ["src/env.ts", "package.json", "docs/migrations.md", "my-package-lock.json.bak", "db/migrated/1.rb"]) {
      assert.equal(editAllowed(file, rules), true, file);
    }
  });

  it("protects credential files at any depth but not look-alikes", () => {
    const { rules } = editRulesFor({});
    for (const file of [".npmrc", "apps/web/.npmrc", "cert.pem", "deploy/keys/server.key", "id_rsa", "home/.ssh/id_rsa.pub", "id_ed25519", ".env.local", "a/b/.env"]) {
      assert.equal(editAllowed(file, rules), false, file);
    }
    for (const file of ["docs/pem.md", "src/keyboard.ts", "src/monkey.ts", "npmrc.md", "src/rsa_id.ts"]) {
      assert.equal(editAllowed(file, rules), true, file);
    }
  });

  it("matches an in-the-middle ** through editAllowed", () => {
    const { rules } = editRulesFor({ allowPaths: ["src/**/gen/*.ts"], allowProtected: true });
    for (const file of ["src/gen/a.ts", "src/x/gen/a.ts", "src/x/y/gen/a.ts"]) assert.equal(editAllowed(file, rules), true, file);
    for (const file of ["gen/a.ts", "lib/gen/a.ts", "src/x/other/a.ts"]) assert.equal(editAllowed(file, rules), false, file);
  });

  it("ends a workspace given with a trailing slash the same as without", () => {
    assert.equal(normalizePathGlob("/work/ws/a/b.ts", "/work/ws/"), "a/b.ts");
    assert.equal(normalizePathGlob("/work/ws/a/", "/work/ws/"), "./a/");
    assert.throws(() => normalizePathGlob("/work/other/a.ts", "/work/ws/"), /outside the workspace/);
  });

  it("treats a missing glob as empty", () => {
    assert.throws(() => normalizePathGlob(null as unknown as string), /cannot be empty/);
  });

  it("does not treat a path that resolves outside through .. in the middle as inside", () => {
    assert.throws(() => normalizePathGlob("/work/ws/a/../../etc/passwd", "/work/ws"), /outside the workspace/);
    assert.throws(() => normalizePathGlob("a/../../x", "/work/ws"), /must not contain/);
  });

  it("applies backslash paths as slash paths", () => {
    const { rules } = editRulesFor({});
    assert.equal(editAllowed("app\\.env", rules), false);
    assert.equal(editAllowed("app\\main.ts", rules), true);
  });

  it("returns no rules at all when nothing is limited and protection is off", () => {
    const empty = editRulesFor({ allowProtected: true });
    assert.deepEqual(empty, { allow: [], protected: empty.protected, allowProtected: true, scope: [], guard: [], rules: [] });
  });

  it("puts the scope before the guard so protected paths stay denied inside allowed folders", () => {
    const { rules, scope, guard } = editRulesFor({ allowPaths: ["src/"] });
    assert.deepEqual(rules, [...scope, ...guard]);
    assert.equal(editAllowed("src/.env", rules), false);
    assert.equal(editAllowed("src/a.ts", rules), true);
    assert.equal(editAllowed("other/a.ts", rules), false);
    assert.equal(editAllowed("src", rules), false);
  });

  it("lets --allow-protected lift the guard but keep the scope", () => {
    const { rules } = editRulesFor({ allowPaths: ["src/"], allowProtected: true });
    assert.equal(editAllowed("src/.env", rules), true);
    assert.equal(editAllowed("lib/.env", rules), false);
  });

  it("configured protected paths and negations apply", () => {
    const { rules, protected: guarded } = editRulesFor({ protectedPaths: ["secrets/", "!.env*"] });
    assert.equal(editAllowed("secrets/a", rules), false);
    assert.equal(editAllowed(".env", rules), true);
    assert.ok(guarded.includes("secrets/"));
  });

  it("deduplicates repeated rules, keeping the last copy", () => {
    const { scope } = editRulesFor({ allowPaths: ["a/", "a/", "b/"] });
    assert.deepEqual(scope.map((r) => r.resource), ["*", "a/*", "*/a/*", "b/*", "*/b/*"]);
  });

  it("resolves absolute allow paths against the workspace and existing folders against root", (t) => {
    const root = createTmpDir("hard-rules-root");
    t.after(() => cleanupTmpDir(root));
    fs.mkdirSync(path.join(root, "docs"));
    const { rules, allow } = editRulesFor({ allowPaths: [path.join(root, "docs")], workspace: root });
    assert.deepEqual(allow, ["./docs"]);
    assert.equal(editAllowed("docs/readme.md", rules), true);
    assert.equal(editAllowed("sub/docs/readme.md", rules), false);
    assert.throws(() => editRulesFor({ allowPaths: ["../x"] }), /must not contain/);
  });

  it("allows files no rule mentions, ignores non-edit rules, and honours ask as not denied", () => {
    assert.equal(editAllowed("x", []), true);
    assert.equal(editAllowed("x", [rule("*", "deny", "read")]), true);
    assert.equal(editAllowed("x", [rule("*", "ask")]), true);
    assert.equal(editAllowed("x", [rule("*", "deny"), rule("x", "allow")]), true);
    assert.equal(editAllowed("x", [rule("x", "allow"), rule("*", "deny")]), false);
  });
});

describe("replaceRules", () => {
  const scope = [rule("*", "deny"), rule("src/*", "allow")];
  const guard = [rule(".env", "deny")];

  it("puts scope first and guard last around the session's own rules", () => {
    const own = rule("secrets/*", "deny");
    assert.deepEqual(replaceRules([own], [], { scope, guard }), [...scope, own, ...guard]);
  });

  it("drops the previous run's rules and any duplicate of the new ones", () => {
    const old = rule("old/*", "allow");
    assert.deepEqual(replaceRules([old, ...scope, ...guard], [old], { scope, guard }), [...scope, ...guard]);
  });

  it("clears an old scope when the new run has none", () => {
    assert.deepEqual(replaceRules([...scope, ...guard], [...scope, ...guard], { scope: [], guard: [] }), []);
  });

  it("keeps extra fields of the session's own rules", () => {
    const extra = { ...rule("x", "allow"), note: "keep" };
    const result = replaceRules([extra], [], { scope: [], guard: [] });
    assert.deepEqual(result, [extra]);
  });

  it("is idempotent", () => {
    const first = replaceRules([], [], { scope, guard });
    assert.deepEqual(replaceRules(first, first, { scope, guard }), first);
  });
});
