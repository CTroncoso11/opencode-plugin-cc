import fs from "node:fs";
import path from "node:path";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { Process, ProcessLive } from "./Process.ts";

/** What the companion can use of codegraph in a folder. It never indexes on its own. */
export interface CodegraphStatus {
  /** The codegraph CLI on PATH. */
  readonly cli: Option.Option<string>;
  /** The folder holds a `.codegraph/` index. */
  readonly indexed: boolean;
}

/** The command that indexes a repository; setup and doctor only suggest it. */
export const CODEGRAPH_INIT = "codegraph init";

const decodeAffected = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ affectedTests: Schema.Array(Schema.String) })));

/** The codegraph CLI: index detection, explore, sync and affected tests. */
export class Codegraph extends Context.Service<Codegraph, {
  readonly status: (directory: string) => Effect.Effect<CodegraphStatus>;
  /** `codegraph explore`: the source and call paths of the named files and symbols. None when it fails. */
  readonly explore: (directory: string, query: string) => Effect.Effect<Option.Option<string>>;
  /** `codegraph node|callers|callees|impact <name>`. None when it fails. */
  readonly lookup: (directory: string, command: CodegraphLookup, name: string) => Effect.Effect<Option.Option<string>>;
  /** `codegraph sync`: refresh the index after edits. */
  readonly sync: (directory: string) => Effect.Effect<boolean>;
  /** `codegraph affected`: the test files that depend on the changed files. None when it fails. */
  readonly affected: (directory: string, files: ReadonlyArray<string>) => Effect.Effect<Option.Option<ReadonlyArray<string>>>;
}>()("opencode/Codegraph") {}

export const CODEGRAPH_LOOKUPS = ["node", "callers", "callees", "impact"] as const;
export type CodegraphLookup = (typeof CODEGRAPH_LOOKUPS)[number];

const MAX_EXPLORE_FILES = "4";

/** Codegraph on the Process service; tests give it a scripted Process. */
export const CodegraphOnProcess = Layer.effect(Codegraph, Effect.gen(function* () {
  const process = yield* Process;
  const cli = process.which("codegraph");
  const output = (directory: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const binary = yield* cli;
      if (Option.isNone(binary)) return Option.none<string>();
      const result = yield* process.run(binary.value, args, { cwd: directory, env: { NO_COLOR: "1" } });
      return result.exitCode === 0 ? Option.some(result.stdout) : Option.none<string>();
    });
  const positional = (directory: string, argv: (value: string) => ReadonlyArray<string>, value: string) =>
    value.startsWith("-") ? Effect.succeed(Option.none<string>()) : output(directory, argv(value));
  return {
    status: (directory) =>
      Effect.gen(function* () {
        const binary = yield* cli;
        const indexed = yield* Effect.sync(() => fs.existsSync(path.join(directory, ".codegraph")));
        return { cli: binary, indexed };
      }),
    explore: (directory, query) => positional(directory, (value) => ["explore", value, "--path", directory, "--max-files", MAX_EXPLORE_FILES], query),
    lookup: (directory, command, name) => positional(directory, (value) => [command, value, "--path", directory], name),
    sync: (directory) => output(directory, ["sync", "--quiet", directory]).pipe(Effect.map(Option.isSome)),
    affected: (directory, files) =>
      output(directory, ["affected", "--json", "--path", directory, ...files]).pipe(
        Effect.map(Option.flatMap(decodeAffected)),
        Effect.map(Option.map((decoded) => decoded.affectedTests)),
      ),
  };
}));

export const CodegraphLive = CodegraphOnProcess.pipe(Layer.provide(ProcessLive));
