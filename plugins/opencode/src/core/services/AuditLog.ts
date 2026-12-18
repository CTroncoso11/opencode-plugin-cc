import { Context, Effect, Layer, Option } from "effect";
import { appendAudit, readAudit, recordAudit } from "../../lib/audit.ts";
import type { JsonRecord } from "../../lib/json.ts";
import { AuditSpend, type AuditFilter } from "../domain/audit.ts";
import { lenientDecoder } from "../domain/decode.ts";

/** The append-only audit log: one JSON line per finished job, one file per workspace. Never fails. */
export class AuditLog extends Context.Service<AuditLog, {
  /** Append a finished job once (the job gets `auditedAt`); whether a line was written. */
  readonly recordJob: (workspace: string, jobId: string) => Effect.Effect<boolean>;
  /** Append a job-shaped record that has no job (the stop review gate). */
  readonly append: (workspace: string, record: JsonRecord) => Effect.Effect<boolean>;
  /** The spend of every line with a timestamp, in one workspace or in every workspace; fields that do not decode are left out. */
  readonly read: (filter?: AuditFilter) => Effect.Effect<ReadonlyArray<AuditSpend>>;
}>()("opencode/AuditLog") {}

const decodeSpend = lenientDecoder(AuditSpend.fields);

export const AuditLogLive = Layer.succeed(AuditLog, {
  recordJob: (workspace, jobId) => Effect.sync(() => recordAudit(workspace, jobId)),
  append: (workspace, record) => Effect.sync(() => appendAudit(workspace, record)),
  read: (filter = {}) => Effect.sync(() => readAudit(filter).flatMap((entry) => Option.toArray(decodeSpend(entry)))),
});
