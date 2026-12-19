import { Context, Effect, Layer, Option } from "effect";
import { appendAudit, auditJobIn, readAudit, recordAudit } from "../../lib/audit.ts";
import type { StateData } from "../../lib/state.ts";
import type { JsonRecord } from "../../lib/json.ts";
import { AuditLine, type AuditFilter } from "../domain/audit.ts";
import { lenientDecoder } from "../domain/decode.ts";

/** The append-only audit log: one JSON line per finished job, one file per workspace. Never fails. */
export class AuditLog extends Context.Service<AuditLog, {
  /** Append a finished job once (the job gets `auditedAt`); whether a line was written. */
  readonly recordJob: (workspace: string, jobId: string) => Effect.Effect<boolean>;
  /**
   * Audit a job inside a StateStore.modify callback, so the line is written
   * before the update that holds the job's final status; whether a line was written.
   */
  readonly recordJobIn: (workspace: string, state: StateData, jobId: string) => boolean;
  /** Append a job-shaped record that has no job (the stop review gate). */
  readonly append: (workspace: string, record: JsonRecord) => Effect.Effect<boolean>;
  /** The entries of one workspace, or of every workspace; a field that does not decode is left out of its entry. */
  readonly read: (filter?: AuditFilter) => Effect.Effect<ReadonlyArray<AuditLine>>;
}>()("opencode/AuditLog") {}

const decodeLine = lenientDecoder(AuditLine.fields);

export const AuditLogLive = Layer.succeed(AuditLog, {
  recordJob: (workspace, jobId) => Effect.sync(() => recordAudit(workspace, jobId)),
  recordJobIn: auditJobIn,
  append: (workspace, record) => Effect.sync(() => appendAudit(workspace, record)),
  read: (filter = {}) => Effect.sync(() => readAudit(filter).flatMap((entry) => Option.toArray(decodeLine(entry)))),
});
