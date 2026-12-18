import { Effect, Option, Schema } from "effect";
import { UsageError } from "../errors.ts";

export const MAX_PARALLEL_TASKS = 16;

export const SplitTask = Schema.Struct({
  title: Schema.optional(Schema.String),
  prompt: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  files: Schema.Array(Schema.String.pipe(Schema.check(Schema.isMinLength(1)))).pipe(Schema.check(Schema.isMinLength(1))),
});
export type SplitTask = typeof SplitTask.Type;

export const SplitPlan = Schema.Struct({ tasks: Schema.Array(SplitTask).pipe(Schema.check(Schema.isMinLength(1))) });
export type SplitPlan = typeof SplitPlan.Type;

const decodePlan = Schema.decodeUnknownOption(SplitPlan);

/** The JSON object in a model answer: a fenced block, else the span from the first "{" to the last "}". */
export function jsonBlock(text: string): unknown {
  const candidates = [
    ...[...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1] ?? "").reverse(),
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  return undefined;
}

/** A path as one spelling: forward slashes, no "./", a trailing "/" kept for folders. */
export const normalizePath = (file: string): string => file.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/");

const covers = (outer: string, inner: string): boolean => outer === inner || inner.startsWith(outer.endsWith("/") ? outer : `${outer}/`);

/** A path that leaves the repository: absolute, a drive path, or with a ".." step. */
export const escapesRepository = (file: string): boolean => /^(?:\/|[A-Za-z]:)/.test(file) || file.split("/").includes("..");

/** The files, or folders, two tasks both claim. */
export function overlappingFiles(tasks: ReadonlyArray<SplitTask>): string[] {
  const shared = new Set<string>();
  const sets = tasks.map((task) => task.files.map(normalizePath));
  for (const [i, left] of sets.entries()) {
    for (const right of sets.slice(i + 1)) {
      for (const a of left) for (const b of right) if (covers(a, b) || covers(b, a)) shared.add(covers(a, b) ? b : a);
    }
  }
  return [...shared].sort();
}

/** Read a planner answer into disjoint tasks; the failure message is what the planner is told. */
export const parseSplitPlan = (text: string, maxTasks: number): Effect.Effect<SplitPlan, UsageError> =>
  Effect.gen(function* () {
    const plan = decodePlan(jsonBlock(text));
    if (Option.isNone(plan)) return yield* new UsageError({ message: 'The answer is not {"tasks":[{"prompt","files"}]} JSON.' });
    if (plan.value.tasks.length > maxTasks) {
      return yield* new UsageError({ message: `The plan has ${plan.value.tasks.length} tasks; at most ${maxTasks}.` });
    }
    const outside = plan.value.tasks.flatMap((task) => task.files.map(normalizePath)).filter(escapesRepository);
    if (outside.length > 0) return yield* new UsageError({ message: `These paths are outside the repository: ${outside.join(", ")}.` });
    const shared = overlappingFiles(plan.value.tasks);
    if (shared.length > 0) return yield* new UsageError({ message: `These files are in more than one task: ${shared.join(", ")}.` });
    return plan.value;
  });
