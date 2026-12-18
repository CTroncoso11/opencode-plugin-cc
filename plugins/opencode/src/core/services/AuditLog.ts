import { Context, Effect, Layer, Option, Schema } from "effect";
import { appendAudit, readAudit, recordAudit } from "../../../scripts/lib/audit.mjs";
import type { JsonRecord } from "../../lib/json.ts";
import { AuditEntry, type AuditFilter } from "../domain/audit.ts";

/** The append-only audit log: one JSON line per finished job, one file per workspace. Never fails. */
export class AuditLog extends Context.Service<AuditLog, {
  /** Append a finished job once (the job gets `auditedAt`); whether a line was written. */
  readonly recordJob: (workspace: string, jobId: string) => Effect.Effect<boolean>;
  /** Append a job-shaped record that has no job (the stop review gate). */
  readonly append: (workspace: string, record: JsonRecord) => Effect.Effect<boolean>;
  /** The entries of one workspace, or of every workspace; lines that do not decode are left out. */
  readonly read: (filter?: AuditFilter) => Effect.Effect<ReadonlyArray<AuditEntry>>;
}>()("opencode/AuditLog") {}

const decodeEntry = Schema.decodeUnknownOption(AuditEntry);

export const AuditLogLive = Layer.succeed(AuditLog, {
  recordJob: (workspace, jobId) => Effect.sync(() => recordAudit(workspace, jobId)),
  append: (workspace, record) => Effect.sync(() => appendAudit(workspace, record)),
  read: (filter = {}) => Effect.sync(() => readAudit(filter).flatMap((entry: unknown) => Option.toArray(decodeEntry(entry)))),
});
