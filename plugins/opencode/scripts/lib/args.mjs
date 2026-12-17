// Argument parsing for the OpenCode companion scripts.

import fs from "node:fs";
import path from "node:path";
import { usageError } from "./errors.mjs";

/** Options every subcommand accepts. */
export const GLOBAL_VALUE_OPTIONS = ["cwd", "workspace"];

const optionExtensions = new Map();

/**
 * @typedef {{ valueOptions?: string[], booleanOptions?: string[], listOptions?: string[], optionalValueOptions?: string[], validators?: Function[] }} OptionSchema
 * `listOptions` may be given more than once; their values collect in an array.
 * `optionalValueOptions` are true alone and take a value only as `--key=value`.
 */

/**
 * Add options to a subcommand from another module, so a pack does not edit
 * the subcommand's own schema. `validate(options, positional, workspace)`
 * runs after parsing and workspace resolution and may throw a usage error.
 * @param {string} command
 * @param {{ valueOptions?: string[], booleanOptions?: string[], listOptions?: string[], optionalValueOptions?: string[], validate?: (options: Record<string, string|boolean|string[]>, positional: string[], workspace: string) => void }} extension
 */
export function extendOptions(command, { valueOptions = [], booleanOptions = [], listOptions = [], optionalValueOptions = [], validate } = {}) {
  const current = optionExtensions.get(command) ?? { valueOptions: [], booleanOptions: [], listOptions: [], optionalValueOptions: [], validators: [] };
  current.valueOptions.push(...valueOptions);
  current.booleanOptions.push(...booleanOptions);
  current.listOptions.push(...listOptions);
  current.optionalValueOptions.push(...optionalValueOptions);
  if (validate) current.validators.push(validate);
  optionExtensions.set(command, current);
}

/**
 * A subcommand's schema with the options other modules added to it.
 * @param {string} command
 * @param {OptionSchema} schema
 * @returns {Required<OptionSchema>}
 */
export function commandSchema(command, schema = {}) {
  const extension = optionExtensions.get(command);
  return {
    valueOptions: [...(schema.valueOptions ?? []), ...(extension?.valueOptions ?? [])],
    booleanOptions: [...(schema.booleanOptions ?? []), ...(extension?.booleanOptions ?? [])],
    listOptions: [...(schema.listOptions ?? []), ...(extension?.listOptions ?? [])],
    optionalValueOptions: [...(schema.optionalValueOptions ?? []), ...(extension?.optionalValueOptions ?? [])],
    validators: [...(schema.validators ?? []), ...(extension?.validators ?? [])],
  };
}

/**
 * Parse CLI arguments into options and positional args.
 * Accepts `--key value` and `--key=value`; everything after `--` is positional.
 * Unknown options are a usage error.
 * @param {string[]} argv
 * @param {OptionSchema} schema
 * @returns {{ options: Record<string, string|boolean|string[]>, positional: string[] }}
 */
export function parseArgs(argv, schema = {}) {
  const listSet = new Set(schema.listOptions ?? []);
  const valueSet = new Set([...GLOBAL_VALUE_OPTIONS, ...(schema.valueOptions ?? []), ...listSet]);
  const boolSet = new Set(schema.booleanOptions ?? []);
  const optionalSet = new Set(schema.optionalValueOptions ?? []);
  const options = {};
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (valueSet.has(key)) {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined) throw usageError(`Option --${key} needs a value.`);
      options[key] = listSet.has(key) ? [...(options[key] ?? []), value] : value;
    } else if (boolSet.has(key) && eq === -1) {
      options[key] = true;
    } else if (optionalSet.has(key)) {
      options[key] = eq === -1 ? true : arg.slice(eq + 1);
    } else {
      throw usageError(`Unknown option --${key}. Use -- before text that starts with --.`);
    }
  }

  return { options, positional };
}

/**
 * The workspace directory the caller asked for with --cwd or --workspace.
 * @param {Record<string, string|boolean>} options
 * @returns {string|undefined}
 */
export function workspaceOption(options) {
  return /** @type {string|undefined} */ (options.cwd ?? options.workspace);
}

let stdinText;

/**
 * Standard input, read once: a validator and the subcommand may both read
 * the prompt.
 * @returns {string}
 */
function readStdinOnce() {
  stdinText ??= fs.readFileSync(0, "utf8");
  return stdinText;
}

/**
 * Read the prompt from --prompt-file (a path, or "-" for stdin) or from the
 * positional words. A leading byte order mark and outer whitespace are removed.
 * @param {Record<string, string|boolean>} options
 * @param {string[]} positional
 * @param {{ readStdin?: () => string }} [io]
 * @returns {string}
 */
export function readPrompt(options, positional, io = {}) {
  const file = options["prompt-file"];
  if (file === undefined) return positional.join(" ").trim();
  if (positional.length > 0) {
    throw usageError("Pass the prompt either as text or with --prompt-file, not both.");
  }
  let text;
  try {
    text = file === "-"
      ? (io.readStdin ?? readStdinOnce)()
      : fs.readFileSync(path.resolve(String(file)), "utf8");
  } catch (err) {
    throw usageError(`Cannot read prompt file ${file}: ${err.code ?? err.message}`);
  }
  return text.replace(/^﻿/, "").trim();
}
