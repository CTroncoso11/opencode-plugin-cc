// Flow files: a YAML list of steps (plan, implement, verify, review, apply),
// each with its own model and budget.

import { Effect, Schema } from "effect";
import { parseYaml } from "../../lib/yaml-lite.ts";
import { fromLegacy, UsageError } from "../errors.ts";

export const STEP_KINDS = ["plan", "implement", "verify", "review", "apply"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

const Positive = Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0)));
const Count = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0)));

/** The limits of one step; they become the --max-* and --timeout flags of its task. */
export const StepBudget = Schema.Struct({
  cost: Schema.optional(Positive),
  steps: Schema.optional(Count),
  files: Schema.optional(Count),
  lines: Schema.optional(Count),
  timeout: Schema.optional(Count),
});
export type StepBudget = typeof StepBudget.Type;

export const FlowStep = Schema.Struct({
  step: Schema.Literals(STEP_KINDS),
  model: Schema.optional(Schema.String),
  budget: Schema.optional(StepBudget),
  prompt: Schema.optional(Schema.String),
  command: Schema.optional(Schema.String),
  retries: Schema.optional(Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 10 })))),
  keep: Schema.optional(Schema.Boolean),
});
export type FlowStep = typeof FlowStep.Type;

export const FlowFile = Schema.Struct({
  name: Schema.optional(Schema.String),
  task: Schema.String,
  model: Schema.optional(Schema.String),
  verify: Schema.optional(Schema.String),
  steps: Schema.Array(FlowStep).pipe(Schema.check(Schema.isMinLength(1))),
});
export type FlowFile = typeof FlowFile.Type;

const decodeFlow = Schema.decodeUnknownEffect(FlowFile);

const order = (kind: StepKind): number => STEP_KINDS.indexOf(kind);

const BUDGET_STEPS: ReadonlySet<StepKind> = new Set(["plan", "implement", "review"]);

/** Order and combination rules the Schema cannot say. */
export function checkFlow(flow: FlowFile): string | null {
  const kinds = flow.steps.map((step) => step.step);
  for (const [index, kind] of kinds.entries()) {
    const previous = kinds[index - 1];
    if (previous !== undefined && order(previous) >= order(kind)) {
      return `step "${kind}" cannot follow "${previous}"; use the order ${STEP_KINDS.join(", ")}, each at most once.`;
    }
  }
  const needsBuild = kinds.find((kind) => order(kind) > order("implement") && !kinds.includes("implement"));
  if (needsBuild) return `step "${needsBuild}" needs an "implement" step before it.`;
  for (const step of flow.steps) {
    if (step.budget && !BUDGET_STEPS.has(step.step)) return `step "${step.step}" has no budget; budgets apply to plan, implement and review.`;
    if (step.step === "verify" && !(step.command ?? flow.verify)) return 'step "verify" needs a command (or a top-level verify).';
    if (step.command && step.step !== "verify") return `only the "verify" step takes a command, not "${step.step}".`;
    if (step.step !== "implement" && step.retries !== undefined) return `only the "implement" step takes retries, not "${step.step}".`;
    if (step.step !== "apply" && step.keep !== undefined) return `only the "apply" step takes keep, not "${step.step}".`;
  }
  return null;
}

/** Parse and check a flow file. */
export const parseFlow = (text: string): Effect.Effect<FlowFile, UsageError> =>
  Effect.gen(function* () {
    const raw = yield* Effect.try({ try: () => parseYaml(text), catch: fromLegacy }).pipe(
      Effect.mapError((error) => new UsageError({ message: error.message })),
    );
    const flow = yield* decodeFlow(raw, { onExcessProperty: "error" }).pipe(
      Effect.mapError((error) => new UsageError({ message: `Invalid flow file: ${error.message}` })),
    );
    const problem = checkFlow(flow);
    if (problem) return yield* new UsageError({ message: `Invalid flow file: ${problem}` });
    return flow;
  });

const BUDGET_FLAGS = { cost: "--max-cost", steps: "--max-steps", files: "--max-files", lines: "--max-lines", timeout: "--timeout" } as const;

/** The task flags of a budget, in a fixed order. */
export const budgetFlags = (budget: StepBudget | undefined): string[] =>
  budget === undefined ? [] : (Object.keys(BUDGET_FLAGS) as Array<keyof StepBudget>).flatMap((key) => {
    const value = budget[key];
    return value === undefined ? [] : [BUDGET_FLAGS[key], String(value)];
  });
