// Task recipes: prompt templates with a default model and agent. Built-in
// recipes can be replaced, and new ones added, with the `recipes` setting.

import type { Recipe } from "../core/domain/config.ts";
import { getConfig } from "./config.ts";
import { usageError } from "./errors.ts";

const TASK_PLACEHOLDER = "{{task}}";

export interface ListedRecipe extends Recipe {
  readonly builtin: boolean;
}

export interface NamedRecipe extends ListedRecipe {
  readonly name: string;
}

const recipePrompt = (intro: string, rules: ReadonlyArray<string>, label: string): string =>
  [intro, ...rules.map((rule) => `- ${rule}`), "", `${label}:`, TASK_PLACEHOLDER].join("\n");

export const BUILTIN_RECIPES: Readonly<Record<string, Recipe>> = Object.freeze({
  tests: {
    agent: "build",
    prompt: recipePrompt("Write or extend automated tests for the target below.", [
      "Follow the test framework, file layout and style the repository already uses.",
      "Cover the main behavior, edge cases and error paths; do not change production code unless a test exposes a real bug, and say so.",
      "Run the relevant tests and report the command and the result.",
    ], "Target"),
  },
  bugfix: {
    agent: "build",
    prompt: recipePrompt("Find and fix the bug described below.", [
      "Reproduce it first (a failing test when practical), then find the root cause before editing.",
      "Make the smallest change that fixes the cause, not only the symptom.",
      "Run the relevant tests and report the root cause, the fix and the test result.",
    ], "Bug"),
  },
  refactor: {
    agent: "build",
    prompt: recipePrompt("Refactor the code described below without changing its behavior.", [
      "Keep public interfaces unless the request says otherwise; remove duplication instead of adding layers.",
      "Run the existing tests before and after, and report both results.",
    ], "Refactor"),
  },
  docs: {
    agent: "build",
    prompt: recipePrompt("Update the documentation described below.", [
      "Check every statement against the code; do not document behavior that does not exist.",
      "Match the tone and format of the existing docs, and change only documentation files.",
    ], "Documentation"),
  },
});

/** Every recipe a workspace can use: built-in ones, replaced or extended by the `recipes` setting. */
export function listRecipes(workspace?: string): Record<string, ListedRecipe> {
  const all: Record<string, ListedRecipe> = {};
  for (const [name, recipe] of Object.entries(BUILTIN_RECIPES)) all[name] = { ...recipe, builtin: true };
  for (const [name, recipe] of Object.entries(getConfig(workspace).recipes)) all[name] = { ...recipe, builtin: false };
  return all;
}

export function findRecipe(name: string, workspace?: string): NamedRecipe {
  const recipes = listRecipes(workspace);
  const recipe = Object.hasOwn(recipes, name) ? recipes[name] : undefined;
  if (!recipe) throw usageError(`Unknown recipe "${name}". Recipes: ${Object.keys(recipes).sort().join(", ")}.`);
  return { name, ...recipe };
}

/** Put the task text into a recipe's prompt: at {{task}}, or after the template. */
export function applyRecipe(template: string, task: string): string {
  return template.includes(TASK_PLACEHOLDER)
    ? template.split(TASK_PLACEHOLDER).join(task)
    : `${template.trimEnd()}\n\n${task}`;
}
