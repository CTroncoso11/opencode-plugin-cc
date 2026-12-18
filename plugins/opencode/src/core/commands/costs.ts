// `costs <subcommand>`: the cost features of the plugin. Each subcommand lives in
// src/core/costs/<name>.ts and loads on demand.

import { Effect, Layer, type Layer as LayerType } from "effect";
import { parseArgs } from "../../lib/args.ts";
import type { ExitCode } from "../../lib/errors.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "../errors.ts";

interface Subcommand<R> {
  readonly program: (argv: ReadonlyArray<string>) => Effect.Effect<ExitCode, CompanionFailure, R>;
  readonly layer: LayerType.Layer<R>;
}

const load = <R>(importer: () => Promise<Subcommand<R>>) => (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure> =>
  Effect.flatMap(Effect.promise(importer), ({ program, layer }) => Effect.provide(program(argv), layer));

export const SUBCOMMANDS = {
  estimate: load(() => import("../costs/estimate.ts")),
  "dry-run": load(() => import("../costs/dry-run.ts")),
  budget: load(() => import("../costs/budget.ts")),
  report: load(() => import("../costs/report.ts")),
  wizard: load(() => import("../costs/wizard.ts")),
  batch: load(() => import("../costs/batch.ts")),
  billing: load(() => import("../costs/billing.ts")),
} as const;

const isSubcommand = (name: string | undefined): name is keyof typeof SUBCOMMANDS =>
  name !== undefined && Object.hasOwn(SUBCOMMANDS, name);

export const costs = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure> => {
  const [name, ...rest] = argv;
  if (isSubcommand(name)) return SUBCOMMANDS[name](rest);
  return Effect.try({ try: () => parseArgs(argv), catch: fromLegacy }).pipe(
    Effect.andThen(Effect.fail(new UsageError({ message: `costs needs a subcommand: ${Object.keys(SUBCOMMANDS).join(", ")}.` }))),
  );
};

export const layer = Layer.empty;
