import { Context, Effect, Layer, Option } from "effect";
import { readAudit } from "../../lib/audit.ts";
import type { AuditFilter } from "../domain/audit.ts";
import { LedgerLine, recordOf, type LedgerRecord } from "../domain/cost-report.ts";
import { lenientDecoder } from "../domain/decode.ts";

/** The costs the plugin recorded (the audit log), one record per finished job. Never fails. */
export class CostLedger extends Context.Service<CostLedger, {
  readonly read: (filter?: AuditFilter) => Effect.Effect<ReadonlyArray<LedgerRecord>>;
}>()("opencode/CostLedger") {}

const decodeLine = lenientDecoder(LedgerLine.fields);

export const CostLedgerLive = Layer.succeed(CostLedger, {
  read: (filter = {}) =>
    Effect.sync(() => readAudit(filter).flatMap((entry) => Option.toArray(decodeLine(entry)).flatMap((line) => {
      const record = recordOf(line);
      return record ? [record] : [];
    }))),
});
