// Model and agent lists: read until they stop changing, then check a name against them.

import { Effect, Ref, Schedule } from "effect";
import { messageOf, UsageError } from "../errors.ts";
import type { OpenCodeError } from "../errors.ts";
import {
  listData, parseModel, type AgentInfo, type Listed, type ListedModel, type ModelRef, type SettledList,
} from "../../lib/opencode-server.ts";

const LIST_TRIES = 12;
const LIST_INTERVAL = "250 millis";

/** "provider/model#variant" as a model reference; a malformed text is a usage error. */
export const parseModelRef = (model: string): Effect.Effect<ModelRef, UsageError> =>
  Effect.try({ try: () => parseModel(model), catch: (cause) => new UsageError({ message: messageOf(cause) }) });

/**
 * Read a server list (models, agents) until it stops changing. In a
 * workspace the server has not loaded yet, the first answers are empty or
 * partial. `first` is a list already read.
 */
export const settleList = <T, E>(read: Effect.Effect<Listed<T>, E>, first: ReadonlyArray<T> | null = null): Effect.Effect<SettledList<T>, E> =>
  Effect.gen(function* () {
    const previous = yield* Ref.make(first);
    const step = Effect.gen(function* () {
      const data = listData(yield* read);
      const before = yield* Ref.getAndSet(previous, data);
      return { data, stable: before !== null && data.length > 0 && data.length === before.length };
    });
    const start = first ? Effect.andThen(Effect.sleep(LIST_INTERVAL), step) : step;
    const last = yield* Effect.repeat(start, {
      schedule: Schedule.spaced(LIST_INTERVAL).pipe(Schedule.upTo({ times: LIST_TRIES - 1 })),
      until: (result) => result.stable,
    });
    return { data: last.data, settled: last.stable };
  });

/** What the model checks read: the server's model list. */
export type ModelRead<M extends ListedModel, E> = (types?: ReadonlyArray<string> | undefined) => Effect.Effect<Listed<M>, E>;

/** The server's model list once it stops changing. */
export const listModelsSettled = <M extends ListedModel, E>(
  read: ModelRead<M, E>,
  { types, first }: { readonly types?: ReadonlyArray<string> | undefined; readonly first?: ReadonlyArray<M> | undefined } = {},
): Effect.Effect<SettledList<M>, E> => settleList(read(types), first ?? null);

const unknownModel = (model: string, ref: ModelRef, models: ReadonlyArray<ListedModel>): UsageError => {
  const providers = [...new Set(models.map((m) => m.providerID))].sort();
  const hint = providers.includes(ref.providerID)
    ? `Provider "${ref.providerID}" has no model "${ref.id}". Run "opencode models" to list model ids.`
    : `Unknown provider "${ref.providerID}". Configured providers: ${providers.join(", ")}.`;
  return new UsageError({ message: `Unknown model "${model}". ${hint}` });
};

/**
 * Check a model reference against the server's model list. A model that is
 * missing from the first answer is checked again once the list is complete.
 * Fails with the reading error when the list cannot be read (see
 * `validateModel`), and with a UsageError when the model is unknown.
 */
export const checkModelStrict = <M extends ListedModel, E>(read: ModelRead<M, E>, model: string): Effect.Effect<boolean, E | UsageError> =>
  Effect.gen(function* () {
    const ref = yield* parseModelRef(model);
    const find = (models: ReadonlyArray<M>) => models.find((m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id));
    let models = listData(yield* read());
    if (!find(models)) models = (yield* listModelsSettled(read, { first: models })).data;
    if (models.length === 0) return false;
    const match = find(models);
    if (!match) return yield* unknownModel(model, ref, models);
    const variants = (match.variants ?? []).map((v) => v.id);
    if (ref.variant && variants.length > 0 && !variants.includes(ref.variant)) {
      return yield* new UsageError({ message: `Model "${ref.providerID}/${ref.id}" has no variant "${ref.variant}". Variants: ${variants.join(", ")}.` });
    }
    return true;
  });

/** `checkModelStrict`, except that a list that cannot be read skips the check (false), so validation never blocks a working setup. */
export const validateModel = <M extends ListedModel>(read: ModelRead<M, OpenCodeError>, model: string): Effect.Effect<boolean, UsageError> =>
  checkModelStrict(read, model).pipe(Effect.catchTag("OpenCodeError", () => Effect.succeed(false)));

/**
 * Check an agent name against the server's agents. An agent missing from the
 * first answer is checked again once the list is complete. Skipped when the
 * list cannot be read, so validation never blocks a working setup.
 */
export const validateAgent = (read: Effect.Effect<Listed<AgentInfo>, OpenCodeError>, agent: string): Effect.Effect<void, UsageError> =>
  Effect.gen(function* () {
    const known = (list: ReadonlyArray<AgentInfo>) => list.some((a) => a.id === agent);
    let agents = listData(yield* read);
    if (!known(agents)) agents = (yield* settleList(read, agents)).data;
    if (agents.length === 0 || known(agents)) return;
    const usable = agents.filter((a) => !a.hidden && a.mode !== "subagent").map((a) => a.id).sort();
    return yield* new UsageError({ message: `Unknown agent "${agent}". Agents: ${usable.join(", ")}.` });
  }).pipe(Effect.catchTag("OpenCodeError", () => Effect.void));
