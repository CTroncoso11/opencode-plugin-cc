import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { filterJobs, parseLimit, parseStatusFilter } from "../../../plugins/opencode/src/lib/job-filters.ts";
import { applyRecipe, BUILTIN_RECIPES, findRecipe, listRecipes } from "../../../plugins/opencode/src/lib/recipes.ts";
import { setConfigValue } from "../../../plugins/opencode/src/lib/config.ts";
import { tmp, withEnv } from "./helpers.ts";

const usage = (pattern: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === EXIT.USAGE && pattern.test(error.message);

describe("parseStatusFilter", () => {
  it("is null when the flag is absent", () => {
    assert.equal(parseStatusFilter(undefined), null);
  });

  it("splits on commas, trims and lowercases", () => {
    assert.deepEqual(parseStatusFilter(" Running , FAILED,waiting-input "), ["running", "failed", "waiting-input"]);
  });

  it("drops empty entries", () => {
    assert.deepEqual(parseStatusFilter("running,,"), ["running"]);
  });

  for (const raw of ["", " , ", "1abc", "run ning", "run_ning", "-x"]) {
    it(`rejects ${JSON.stringify(raw)} with a usage error that quotes it`, () => {
      assert.throws(() => parseStatusFilter(raw), usage(new RegExp(`not ${JSON.stringify(raw).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)));
    });
  }
});

describe("parseLimit", () => {
  it("is null when the flag is absent", () => {
    assert.equal(parseLimit(undefined), null);
  });

  for (const [raw, expected] of [["1", 1], ["25", 25], [" 3 ", 3], ["1e1", 10]] as const) {
    it(`reads ${JSON.stringify(raw)} as ${expected}`, () => {
      assert.equal(parseLimit(raw), expected);
    });
  }

  for (const raw of ["0", "-2", "1.5", "abc", "", "NaN", "Infinity"]) {
    it(`rejects ${JSON.stringify(raw)}`, () => {
      assert.throws(() => parseLimit(raw), usage(/--limit needs a whole number of 1 or more/));
    });
  }
});

describe("filterJobs", () => {
  const jobs = [
    { id: "a", status: "running", title: "Fix Login" },
    { id: "b", status: "waiting-input", request: { flags: { title: "Write docs" } } },
    { id: "c", status: "failed", recipe: "tests" },
    { id: "d", status: "cancelled" },
    { id: "e" },
    { id: "f", status: null, title: "Login page" },
  ];
  const ids = (filters?: Parameters<typeof filterJobs>[1]) => filterJobs(jobs, filters).map((job) => job.id);

  it("keeps every job without filters", () => {
    assert.deepEqual(ids(), ["a", "b", "c", "d", "e", "f"]);
    assert.deepEqual(ids({}), ["a", "b", "c", "d", "e", "f"]);
  });

  it("treats an empty status list and an empty title as no filter", () => {
    assert.deepEqual(ids({ status: [], title: "" }), ["a", "b", "c", "d", "e", "f"]);
    assert.deepEqual(ids({ status: null, title: null }), ["a", "b", "c", "d", "e", "f"]);
  });

  it("matches an exact status", () => {
    assert.deepEqual(ids({ status: ["failed"] }), ["c"]);
    assert.deepEqual(ids({ status: ["failed", "cancelled"] }), ["c", "d"]);
  });

  it("expands the active and finished groups; a job without status is finished", () => {
    assert.deepEqual(ids({ status: ["active"] }), ["a", "b"]);
    assert.deepEqual(ids({ status: ["finished"] }), ["c", "d", "e", "f"]);
  });

  it("does not treat prototype keys as groups", () => {
    assert.deepEqual(ids({ status: ["constructor"] }), []);
    assert.deepEqual(ids({ status: ["toString"] }), []);
  });

  it("matches the title case-insensitively from the title, the flag or the recipe", () => {
    assert.deepEqual(ids({ title: "login" }), ["a", "f"]);
    assert.deepEqual(ids({ title: "WRITE" }), ["b"]);
    assert.deepEqual(ids({ title: "tests recipe" }), ["c"]);
  });

  it("never matches a job without a title", () => {
    assert.deepEqual(ids({ title: "zzz" }), []);
  });

  it("requires every filter", () => {
    assert.deepEqual(ids({ status: ["active"], title: "login" }), ["a"]);
    assert.deepEqual(ids({ status: ["failed"], title: "login" }), []);
  });

  it("does not modify the input", () => {
    const before = JSON.stringify(jobs);
    filterJobs(jobs, { status: ["active"] });
    assert.equal(JSON.stringify(jobs), before);
  });
});

describe("recipes", () => {
  function workspaceWithRecipes(t: Parameters<typeof tmp>[0], recipes?: unknown): string {
    withEnv(t, { OPENCODE_COMPANION_DATA: tmp(t, "recipes-data") });
    const workspace = tmp(t, "recipes-ws");
    if (recipes !== undefined) setConfigValue(workspace, "recipes", recipes);
    return workspace;
  }

  it("lists the four built-in recipes, each with a {{task}} slot and the build agent", (t) => {
    const all = listRecipes(workspaceWithRecipes(t));
    assert.deepEqual(Object.keys(all).sort(), ["bugfix", "docs", "refactor", "tests"]);
    for (const recipe of Object.values(all)) {
      assert.equal(recipe.builtin, true);
      assert.equal(recipe.agent, "build");
      assert.ok(recipe.prompt.endsWith("{{task}}"));
    }
  });

  it("the built-in table is frozen", () => {
    assert.ok(Object.isFrozen(BUILTIN_RECIPES));
  });

  it("a configured recipe is added and marked as not built-in", (t) => {
    const all = listRecipes(workspaceWithRecipes(t, { lint: { prompt: "Lint: {{task}}", agent: "plan" } }));
    assert.deepEqual(all["lint"], { prompt: "Lint: {{task}}", agent: "plan", builtin: false });
    assert.equal(all["tests"]?.builtin, true);
  });

  it("a configured recipe replaces the built-in one of the same name", (t) => {
    const all = listRecipes(workspaceWithRecipes(t, { tests: { prompt: "Mine" } }));
    assert.deepEqual(all["tests"], { prompt: "Mine", builtin: false });
  });

  it("finds a recipe by name and returns its name", (t) => {
    const found = findRecipe("bugfix", workspaceWithRecipes(t));
    assert.equal(found.name, "bugfix");
    assert.equal(found.builtin, true);
  });

  it("an unknown name is a usage error that lists the recipes sorted", (t) => {
    const workspace = workspaceWithRecipes(t, { zed: { prompt: "z" } });
    assert.throws(() => findRecipe("nope", workspace), usage(/Unknown recipe "nope"\. Recipes: bugfix, docs, refactor, tests, zed\./));
  });

  it("names that are prototype keys are unknown", (t) => {
    const workspace = workspaceWithRecipes(t);
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      assert.throws(() => findRecipe(name, workspace), usage(/Unknown recipe/));
    }
  });

  describe("applyRecipe", () => {
    it("replaces every {{task}} slot", () => {
      assert.equal(applyRecipe("A {{task}} B {{task}}", "X"), "A X B X");
    });

    it("keeps $ patterns in the task as written", () => {
      assert.equal(applyRecipe("Do: {{task}}", "cost $& and $1"), "Do: cost $& and $1");
    });

    it("appends the task after a blank line when the template has no slot", () => {
      assert.equal(applyRecipe("Do the thing.\n\n", "X"), "Do the thing.\n\nX");
    });

    it("renders every built-in recipe with the task once at the end", () => {
      for (const recipe of Object.values(BUILTIN_RECIPES)) {
        const prompt = applyRecipe(recipe.prompt, "TASK-TEXT");
        assert.ok(prompt.endsWith("\nTASK-TEXT"));
        assert.equal(prompt.split("TASK-TEXT").length, 2);
      }
    });
  });
});
