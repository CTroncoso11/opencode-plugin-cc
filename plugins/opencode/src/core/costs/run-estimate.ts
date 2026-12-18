// The estimate of a task run, for the promise-based job hooks.

import { Effect, Layer } from "effect";
import { ProcessLive } from "../services/Process.ts";
import { SettingsLive } from "../services/Settings.ts";
import { TokenEstimatorWithServer } from "../services/TokenEstimator.ts";
import { estimatePrompt, type PromptRequest } from "./estimate.ts";

const layer = Layer.mergeAll(SettingsLive, TokenEstimatorWithServer, ProcessLive);

/** The warnings an estimate of the run raises (`estimate.warnUSD`, `estimate.warnTokens`). */
export const estimateWarnings = (request: PromptRequest): Promise<ReadonlyArray<string>> =>
  Effect.runPromise(estimatePrompt(request).pipe(Effect.map(({ warnings }) => warnings), Effect.provide(layer)));
