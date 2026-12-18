// Argument parsing for the OpenCode companion.

import fs from "node:fs";
import path from "node:path";
import { errorCode, messageOf, usageError } from "./errors.ts";

/** Options every subcommand accepts. */
export const GLOBAL_VALUE_OPTIONS: ReadonlyArray<string> = ["cwd", "workspace"];

export type OptionValue = string | boolean | string[];
export type ParsedOptions = Record<string, OptionValue>;
/** Runs after parsing and workspace resolution; throws a usage error to reject. */
export type OptionValidator = (options: ParsedOptions, positional: string[], workspace: string) => void;

/**
 * `listOptions` may be given more than once; their values collect in an array.
 * `optionalValueOptions` are true alone and take a value only as `--key=value`.
 */
export interface OptionSchema {
  readonly valueOptions?: ReadonlyArray<string>;
  readonly booleanOptions?: ReadonlyArray<string>;
  readonly listOptions?: ReadonlyArray<string>;
  readonly optionalValueOptions?: ReadonlyArray<string>;
  readonly validators?: ReadonlyArray<OptionValidator>;
}

export interface OptionExtension {
  readonly valueOptions?: ReadonlyArray<string>;
  readonly booleanOptions?: ReadonlyArray<string>;
  readonly listOptions?: ReadonlyArray<string>;
  readonly optionalValueOptions?: ReadonlyArray<string>;
  readonly validate?: OptionValidator;
}

export interface FullOptionSchema {
  valueOptions: string[];
  booleanOptions: string[];
  listOptions: string[];
  optionalValueOptions: string[];
  validators: OptionValidator[];
}

export interface ParsedArgs {
  readonly options: ParsedOptions;
  readonly positional: string[];
}

const emptySchema = (): FullOptionSchema => ({ valueOptions: [], booleanOptions: [], listOptions: [], optionalValueOptions: [], validators: [] });

const optionExtensions = new Map<string, FullOptionSchema>();

/**
 * Add options to a subcommand from another module, so a pack does not edit
 * the subcommand's own schema. `validate(options, positional, workspace)`
 * runs after parsing and workspace resolution and may throw a usage error.
 */
export function extendOptions(command: string, { valueOptions = [], booleanOptions = [], listOptions = [], optionalValueOptions = [], validate }: OptionExtension = {}): void {
  const current = optionExtensions.get(command) ?? emptySchema();
  current.valueOptions.push(...valueOptions);
  current.booleanOptions.push(...booleanOptions);
  current.listOptions.push(...listOptions);
  current.optionalValueOptions.push(...optionalValueOptions);
  if (validate) current.validators.push(validate);
  optionExtensions.set(command, current);
}

/** A subcommand's schema with the options other modules added to it. */
export function commandSchema(command: string, schema: OptionSchema = {}): FullOptionSchema {
  const extension = optionExtensions.get(command) ?? emptySchema();
  return {
    valueOptions: [...(schema.valueOptions ?? []), ...extension.valueOptions],
    booleanOptions: [...(schema.booleanOptions ?? []), ...extension.booleanOptions],
    listOptions: [...(schema.listOptions ?? []), ...extension.listOptions],
    optionalValueOptions: [...(schema.optionalValueOptions ?? []), ...extension.optionalValueOptions],
    validators: [...(schema.validators ?? []), ...extension.validators],
  };
}

/**
 * Parse CLI arguments into options and positional args.
 * Accepts `--key value` and `--key=value`; everything after `--` is positional.
 * Unknown options are a usage error.
 */
export function parseArgs(argv: ReadonlyArray<string>, schema: OptionSchema = {}): ParsedArgs {
  const listSet = new Set(schema.listOptions ?? []);
  const valueSet = new Set([...GLOBAL_VALUE_OPTIONS, ...(schema.valueOptions ?? []), ...listSet]);
  const boolSet = new Set(schema.booleanOptions ?? []);
  const optionalSet = new Set(schema.optionalValueOptions ?? []);
  const options: ParsedOptions = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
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
      const previous = options[key];
      options[key] = listSet.has(key) ? [...(Array.isArray(previous) ? previous : []), value] : value;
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

/** The workspace directory the caller asked for with --cwd or --workspace. */
export function workspaceOption(options: Readonly<Record<string, unknown>>): string | undefined {
  const value = options["cwd"] ?? options["workspace"];
  return typeof value === "string" ? value : undefined;
}

let stdinText: string | undefined;

/** Standard input, read once: a validator and the subcommand may both read the prompt. */
function readStdinOnce(): string {
  stdinText ??= fs.readFileSync(0, "utf8");
  return stdinText;
}

export interface PromptIO {
  readonly readStdin?: () => string;
}

/**
 * Read the prompt from --prompt-file (a path, or "-" for stdin) or from the
 * positional words. A leading byte order mark and outer whitespace are removed.
 */
export function readPrompt(options: Readonly<Record<string, unknown>>, positional: ReadonlyArray<string>, io: PromptIO = {}): string {
  const file = options["prompt-file"];
  if (file === undefined) return positional.join(" ").trim();
  if (positional.length > 0) {
    throw usageError("Pass the prompt either as text or with --prompt-file, not both.");
  }
  let text: string;
  try {
    text = file === "-"
      ? (io.readStdin ?? readStdinOnce)()
      : fs.readFileSync(path.resolve(String(file)), "utf8");
  } catch (err) {
    throw usageError(`Cannot read prompt file ${String(file)}: ${errorCode(err) ?? messageOf(err)}`);
  }
  return text.replace(/^\uFEFF/, "").trim();
}
