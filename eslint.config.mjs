// @ts-check
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

/**
 * Yield each `{...}` type expression of a JSDoc comment, nested braces included.
 * @param {string} text
 * @returns {Generator<string>}
 */
function* braceGroups(text) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{" && depth++ === 0) start = i + 1;
    else if (text[i] === "}" && depth > 0 && --depth === 0) yield text.slice(start, i);
  }
}

/** @type {import("eslint").ESLint.Plugin} */
const local = {
  rules: {
    "no-jsdoc-any": {
      meta: {
        type: "problem",
        schema: [],
        messages: { any: "Do not use 'any' or '*' in a JSDoc type; use a precise type or unknown." },
      },
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (comment.type !== "Block" || !comment.value.startsWith("*") || !comment.loc) continue;
              for (const type of braceGroups(comment.value)) {
                if (/\bany\b/.test(type) || /^\s*\*\s*$/.test(type)) {
                  context.report({ loc: comment.loc, messageId: "any" });
                  break;
                }
              }
            }
          },
        };
      },
    },
  },
};

export default defineConfig(
  { ignores: ["**/node_modules/", "plugins/opencode/dist/", ".bench/"] },
  {
    files: ["**/*.ts"],
    extends: [tseslint.configs.base],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      // An implicit `any` (from JSON.parse, or a JavaScript module without
      // types) must not flow into TypeScript code either.
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-return": "error",
    },
  },
  {
    files: ["**/*.{ts,mjs,js}"],
    plugins: { local },
    rules: { "local/no-jsdoc-any": "error" },
  },
);
