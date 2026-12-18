// Per-step events of a task run, built from the server's session events:
// step start and end (tokens, cost, timing, files), tool calls and their
// ends. A pure tracker turns raw events into these; the task runner streams
// them to the step hooks (src/lib/step-hooks.ts).

import { Data, Option, Schema } from "effect";
import type { TokenTotals } from "./usage.ts";

export type StepEvent = Data.TaggedEnum<{
  /** The run sent its prompt. `at` is the companion's clock. */
  RunStarted: { readonly jobId: string; readonly sessionId: string; readonly at: number };
  /** The run ended; `ok` is false when it failed or was interrupted. */
  RunEnded: { readonly jobId: string; readonly sessionId: string; readonly at: number; readonly ok: boolean; readonly durationMs: number };
  /** A model step began. `step` counts from 1; `at` is the server's clock. */
  StepStarted: { readonly jobId: string; readonly sessionId: string; readonly step: number; readonly at: number; readonly model: string | null };
  StepEnded: {
    readonly jobId: string;
    readonly sessionId: string;
    readonly step: number;
    readonly at: number;
    /** 0 when the step's start was not seen. */
    readonly durationMs: number;
    readonly finish: string;
    readonly tokens: TokenTotals;
    readonly costUSD: number;
  };
  ToolCalled: { readonly jobId: string; readonly sessionId: string; readonly step: number; readonly at: number; readonly callId: string; readonly tool: string | null; readonly input: unknown };
  ToolEnded: {
    readonly jobId: string;
    readonly sessionId: string;
    readonly step: number;
    readonly at: number;
    readonly callId: string;
    readonly tool: string | null;
    readonly ok: boolean;
    /** 0 when the call was not seen. */
    readonly durationMs: number;
  };
  /** Files a step changed, relative to the session's directory. */
  FilesChanged: { readonly jobId: string; readonly sessionId: string; readonly step: number; readonly at: number; readonly files: ReadonlyArray<string> };
}>;

export const StepEvent = Data.taggedEnum<StepEvent>();
export type StepEventTag = StepEvent["_tag"];

/** The server event types the tracker reads. */
export const STEP_EVENT_TYPES = [
  "session.step.started", "session.step.ended", "session.tool.input.started", "session.tool.called", "session.tool.success", "session.tool.failed",
] as const;

const Ids = { sessionID: Schema.String, assistantMessageID: Schema.optional(Schema.String) };
const Num = Schema.optional(Schema.Number);
const RawTokens = Schema.Struct({ input: Num, output: Num, reasoning: Num, cache: Schema.optional(Schema.Struct({ read: Num, write: Num })) });
const ModelRef = Schema.Struct({ providerID: Schema.optional(Schema.String), id: Schema.optional(Schema.String) });

const RawEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session.step.started"), created: Num, data: Schema.Struct({ ...Ids, model: Schema.optional(ModelRef), started: Num }) }),
  Schema.Struct({
    type: Schema.Literal("session.step.ended"),
    created: Num,
    data: Schema.Struct({ ...Ids, finish: Schema.optional(Schema.String), cost: Num, tokens: Schema.optional(RawTokens), files: Schema.optional(Schema.Array(Schema.String)) }),
  }),
  Schema.Struct({ type: Schema.Literal("session.tool.input.started"), created: Num, data: Schema.Struct({ ...Ids, id: Schema.String, name: Schema.String }) }),
  Schema.Struct({ type: Schema.Literal("session.tool.called"), created: Num, data: Schema.Struct({ ...Ids, id: Schema.String, input: Schema.optional(Schema.Unknown) }) }),
  Schema.Struct({ type: Schema.Literals(["session.tool.success", "session.tool.failed"]), created: Num, data: Schema.Struct({ ...Ids, id: Schema.String }) }),
]);
const decodeRaw = Schema.decodeUnknownOption(RawEvent);

/** What the tracker remembers between events. */
export interface StepTrackerState {
  readonly step: number;
  readonly stepStartedAt: number | null;
  readonly toolNames: ReadonlyMap<string, string>;
  readonly toolStarts: ReadonlyMap<string, number>;
}

export const initialStepState: StepTrackerState = { step: 0, stepStartedAt: null, toolNames: new Map(), toolStarts: new Map() };

const n = (value: number | undefined): number => value ?? 0;

const withEntry = <V>(map: ReadonlyMap<string, V>, key: string, value: V): ReadonlyMap<string, V> => new Map(map).set(key, value);

const without = <V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

/**
 * Turn one raw server event into step events. Events of other sessions or
 * types, and events that do not decode, give none. `now` stands in for an
 * event without a `created` time.
 */
export function trackStep(
  state: StepTrackerState,
  raw: unknown,
  run: { readonly jobId: string; readonly sessionId: string },
  now: number,
): readonly [StepTrackerState, ReadonlyArray<StepEvent>] {
  const decoded = decodeRaw(raw);
  if (Option.isNone(decoded) || decoded.value.data.sessionID !== run.sessionId) return [state, []];
  const event = decoded.value;
  const at = event.created ?? now;
  const base = { jobId: run.jobId, sessionId: run.sessionId };
  switch (event.type) {
    case "session.step.started": {
      const step = state.step + 1;
      const model = event.data.model?.providerID && event.data.model.id ? `${event.data.model.providerID}/${event.data.model.id}` : null;
      return [{ ...state, step, stepStartedAt: event.data.started ?? at }, [StepEvent.StepStarted({ ...base, step, at, model })]];
    }
    case "session.step.ended": {
      const { tokens, files = [] } = event.data;
      const ended = StepEvent.StepEnded({
        ...base,
        step: state.step,
        at,
        durationMs: state.stepStartedAt === null ? 0 : Math.max(0, at - state.stepStartedAt),
        finish: event.data.finish ?? "unknown",
        tokens: {
          input: n(tokens?.input), output: n(tokens?.output), reasoning: n(tokens?.reasoning),
          cacheRead: n(tokens?.cache?.read), cacheWrite: n(tokens?.cache?.write),
        },
        costUSD: n(event.data.cost),
      });
      const changed = files.length > 0 ? [StepEvent.FilesChanged({ ...base, step: state.step, at, files })] : [];
      return [{ ...state, stepStartedAt: null }, [ended, ...changed]];
    }
    case "session.tool.input.started":
      return [{ ...state, toolNames: withEntry(state.toolNames, event.data.id, event.data.name) }, []];
    case "session.tool.called": {
      const callId = event.data.id;
      const called = StepEvent.ToolCalled({ ...base, step: state.step, at, callId, tool: state.toolNames.get(callId) ?? null, input: event.data.input ?? null });
      return [{ ...state, toolStarts: withEntry(state.toolStarts, callId, at) }, [called]];
    }
    case "session.tool.success":
    case "session.tool.failed": {
      const callId = event.data.id;
      const started = state.toolStarts.get(callId);
      const ended = StepEvent.ToolEnded({
        ...base, step: state.step, at, callId, tool: state.toolNames.get(callId) ?? null,
        ok: event.type === "session.tool.success", durationMs: started === undefined ? 0 : Math.max(0, at - started),
      });
      return [{ ...state, toolNames: without(state.toolNames, callId), toolStarts: without(state.toolStarts, callId) }, [ended]];
    }
  }
}
