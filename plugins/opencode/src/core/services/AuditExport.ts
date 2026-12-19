import fs from "node:fs";
import { Context, Effect, Layer, Schema } from "effect";
import { checkAuditLogs, readAudit } from "../../lib/audit.ts";
import { loadSigningKey, signBundle, verifyBundle, type BundleMeta } from "../../lib/audit-chain.ts";
import type { LogReport } from "../../lib/audit-log-chain.ts";
import type { JsonRecord } from "../../lib/json.ts";
import type { AuditFilter } from "../domain/audit.ts";
import { AuditBundle, type VerifyReport } from "../domain/policy.ts";
import { messageOf, StateError, UsageError } from "../errors.ts";

/** Signed exports of the audit log: read the lines, sign them in a hash chain, check a bundle offline; and checks of the live log. */
export class AuditExport extends Context.Service<AuditExport, {
  /** The raw audit lines of a workspace (or of every workspace), oldest first. */
  readonly entries: (filter: AuditFilter) => Effect.Effect<ReadonlyArray<JsonRecord>, StateError>;
  /** Chain and sign lines; the key is `keyFile`, else the plugin's own key (made on first use). */
  readonly sign: (entries: ReadonlyArray<JsonRecord>, meta: BundleMeta, keyFile?: string) => Effect.Effect<AuditBundle, UsageError | StateError>;
  /** Check a bundle; with `publicKeyFile` it must be signed by that key. */
  readonly verify: (bundle: AuditBundle, publicKeyFile?: string) => Effect.Effect<VerifyReport, UsageError>;
  /** Check the hash chain of the live audit log of a workspace, or of every workspace. */
  readonly checkLogs: (workspace?: string) => Effect.Effect<ReadonlyArray<LogReport>, StateError>;
  readonly readBundle: (file: string) => Effect.Effect<AuditBundle, UsageError>;
  readonly write: (file: string, text: string) => Effect.Effect<void, StateError>;
}>()("opencode/AuditExport") {}

const readText = (file: string) =>
  Effect.try({ try: () => fs.readFileSync(file, "utf8"), catch: (error) => new UsageError({ message: `Cannot read ${file}: ${messageOf(error)}` }) });

const byTime = (a: JsonRecord, b: JsonRecord): number =>
  Date.parse(String(a["ts"])) - Date.parse(String(b["ts"])) || JSON.stringify(a).localeCompare(JSON.stringify(b));

const decodeBundle = Schema.decodeUnknownEffect(AuditBundle);

export const AuditExportLive = Layer.succeed(AuditExport, {
  entries: (filter) => Effect.try({
    try: () => readAudit(filter).toSorted(byTime),
    catch: (error) => new StateError({ message: `Cannot read the audit log: ${messageOf(error)}`, cause: error }),
  }),
  sign: (entries, meta, keyFile) => Effect.try({
    try: () => signBundle(entries, meta, loadSigningKey(keyFile)),
    catch: (error) => (keyFile ? new UsageError({ message: messageOf(error) }) : new StateError({ message: `Cannot use the audit signing key: ${messageOf(error)}`, cause: error })),
  }),
  verify: (bundle, publicKeyFile) => Effect.gen(function* () {
    const pinned = publicKeyFile === undefined ? undefined : yield* readText(publicKeyFile);
    return verifyBundle(bundle, pinned);
  }),
  checkLogs: (workspace) => Effect.try({
    try: () => checkAuditLogs(workspace),
    catch: (error) => new StateError({ message: `Cannot check the audit log: ${messageOf(error)}`, cause: error }),
  }),
  readBundle: (file) => readText(file).pipe(
    Effect.flatMap((text) => Effect.try({ try: (): unknown => JSON.parse(text), catch: () => new UsageError({ message: `${file} is not valid JSON.` }) })),
    Effect.flatMap((data) => decodeBundle(data).pipe(Effect.mapError(() => new UsageError({ message: `${file} is not a signed audit export.` })))),
  ),
  write: (file, text) => Effect.try({ try: () => fs.writeFileSync(file, text), catch: (error) => new StateError({ message: `Cannot write ${file}: ${messageOf(error)}`, cause: error }) }),
});
