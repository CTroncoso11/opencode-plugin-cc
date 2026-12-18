import { Schema } from "effect";

/** The last outcome of a task's `--verify` command (`job.verify`). */
export const VerifyResult = Schema.Struct({
  cmd: Schema.String,
  passed: Schema.NullOr(Schema.Boolean),
  attempts: Schema.Number,
  output: Schema.String,
});
export type VerifyResult = typeof VerifyResult.Type;

/** One run of a verify or setup command (`runVerifyCommand`). */
export interface VerifyRun {
  readonly passed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}
