// Task recipes: prompt templates with a default model and agent. Built-in
// recipes can be replaced, and new ones added, with the `recipes` setting.

import { usageError } from "./errors.mjs";
import { getConfig } from "./config.mjs";

const TASK_PLACEHOLDER = "{{task}}";

export const BUILTIN_RECIPES = Object.freeze({
  tests: {
    agent: "build",
    prompt: [
      "Write or extend automated tests for the target below.",
      "- Follow the test framework, file layout and style the repository already uses.",
      "- Cover the main behavior, edge cases and error paths; do not change production code unless a test exposes a real bug, and say so.",
      "- Run the relevant tests and report the command and the result.",
      "",
      "Target:",
      TASK_PLACEHOLDER,
    ].join("\n"),
  },
  bugfix: {
    agent: "build",
    prompt: [
      "Find and fix the bug described below.",
      "- Reproduce it first (a failing test when practical), then find the root cause before editing.",
      "- Make the smallest change that fixes the cause, not only the symptom.",
      "- Run the relevant tests and report the root cause, the fix and the test result.",
      "",
      "Bug:",
      TASK_PLACEHOLDER,
    ].join("\n"),
  },
  refactor: {
    agent: "build",
    prompt: [
      "Refactor the code described below without changing its behavior.",
      "- Keep public interfaces unless the request says otherwise; remove duplication instead of adding layers.",
      "- Run the existing tests before and after, and report both results.",
      "",
      "Refactor:",
      TASK_PLACEHOLDER,
    ].join("\n"),
  },
  docs: {
    agent: "build",
    prompt: [
      "Update the documentation described below.",
      "- Check every statement against the code; do not document behavior that does not exist.",
      "- Match the tone and format of the existing docs, and change only documentation files.",
      "",
      "Documentation:",
      TASK_PLACEHOLDER,
    ].join("\n"),
  },
});

/**
 * Every recipe a workspace can use: built-in ones, replaced or extended by
 * the `recipes` setting.
 * @param {string} [workspace]
 * @returns {Record<string, { prompt: string, model?: string, agent?: string, builtin: boolean }>}
 */
export function listRecipes(workspace) {
  const configured = getConfig(workspace).recipes ?? {};
  const all = {};
  for (const [name, recipe] of Object.entries(BUILTIN_RECIPES)) all[name] = { ...recipe, builtin: true };
  for (const [name, recipe] of Object.entries(configured)) all[name] = { ...recipe, builtin: false };
  return all;
}

/**
 * @param {string} name
 * @param {string} [workspace]
 * @returns {{ name: string, prompt: string, model?: string, agent?: string, builtin: boolean }}
 */
export function findRecipe(name, workspace) {
  const recipes = listRecipes(workspace);
  if (!Object.hasOwn(recipes, name)) {
    throw usageError(`Unknown recipe "${name}". Recipes: ${Object.keys(recipes).sort().join(", ")}.`);
  }
  return { name, ...recipes[name] };
}

/**
 * Put the task text into a recipe's prompt: at {{task}}, or after the template.
 * @param {string} template
 * @param {string} task
 * @returns {string}
 */
export function applyRecipe(template, task) {
  return template.includes(TASK_PLACEHOLDER)
    ? template.split(TASK_PLACEHOLDER).join(task)
    : `${template.trimEnd()}\n\n${task}`;
}
