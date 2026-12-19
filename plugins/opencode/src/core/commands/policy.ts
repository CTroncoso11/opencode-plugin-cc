import { Clock, Console, Effect, Layer } from "effect";
import { approvalFor, approvalSessionRules } from "../../lib/approval-rules.ts";
import type { LogReport } from "../../lib/audit-log-chain.ts";
import { EXIT } from "../../lib/errors.ts";
import { localDate } from "../../lib/local-day.ts";
import { commandInput } from "../cli.ts";
import { PolicyOptions, type PolicyFlags, type TeamState, type VerifyReport } from "../domain/policy.ts";
import { UsageError } from "../errors.ts";
import { AuditExport, AuditExportLive } from "../services/AuditExport.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { TeamPolicy, TeamPolicyLive } from "../services/TeamPolicy.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const SUBCOMMANDS = ["show", "check", "export", "verify"] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

const isSubcommand = (value: string): value is Subcommand => SUBCOMMANDS.some((name) => name === value);

const usage = (message: string) => new UsageError({ message });

const json = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

/** Local midnight of a YYYY-MM-DD date. */
const dayStart = (flag: string, value: string) =>
  Effect.gen(function* () {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    const ms = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime() : Number.NaN;
    if (!Number.isFinite(ms) || localDate(ms) !== value) return yield* usage(`--${flag} needs a date as YYYY-MM-DD, not "${value}".`);
    return ms;
  });

const teamLines = (team: TeamState): string[] => {
  if (!team.found) return [`Team file: none (${team.file})`];
  return [
    `Team file: ${team.file}`,
    `Enforced: ${team.enforce.length > 0 ? team.enforce.join(", ") : "nothing (the team's values are defaults)"}`,
    ...team.overridden.map((entry) => `Overridden by the team: your value of ${entry} is ignored.`),
    ...team.problems.map((problem) => `Problem: ${problem}`),
  ];
};

const show = (workspace: string, asJson: boolean) =>
  Effect.gen(function* () {
    const team = yield* (yield* TeamPolicy).load(workspace);
    const config = yield* (yield* Settings).get(workspace);
    if (asJson) {
      yield* json({ workspace, team, approvalRules: config.approvalRules, budgets: config.budgets });
      return EXIT.OK;
    }
    const rules = config.approvalRules.map((rule) => `- ${rule.path}: ${rule.action}`);
    yield* Effect.forEach([
      ...teamLines(team),
      `Approval rules: ${rules.length > 0 ? "" : "none"}`.trimEnd(),
      ...rules,
    ], (line) => Console.log(line), { discard: true });
    return EXIT.OK;
  });

const check = (workspace: string, files: ReadonlyArray<string>, asJson: boolean) =>
  Effect.gen(function* () {
    if (files.length === 0) return yield* usage("policy check needs one or more paths.");
    const config = yield* (yield* Settings).get(workspace);
    const rules = yield* Effect.try({
      try: () => approvalSessionRules({ rules: config.approvalRules, workspace }),
      catch: (error) => usage(error instanceof Error ? error.message : String(error)),
    });
    const results = files.map((file) => {
      const effect = approvalFor(file, rules);
      return { path: file, decision: effect ?? "allow", rule: effect !== null };
    });
    if (asJson) yield* json({ results });
    else {
      yield* Effect.forEach(results, (result) => Console.log(`${result.path}: ${result.decision}${result.rule ? "" : " (no rule: the session default applies)"}`), { discard: true });
      yield* Console.log("Rules cover the edit permission only; shell edits (sed -i, redirects) are not checked.");
    }
    return EXIT.OK;
  });

const logLines = ({ file, ok, count, unprotected, problems }: LogReport): string[] => [
  `Audit log ${file} ${ok ? `is intact: ${count} chained line(s)` : "was changed outside the plugin"}.`,
  ...problems.map((problem) => `- ${problem}`),
  ...(unprotected > 0 ? [`${unprotected} older line(s) are from before the chain and cannot be checked.`] : []),
];

const verifyLogs = (workspace: string | undefined, asJson: boolean) =>
  Effect.gen(function* () {
    const logs = yield* (yield* AuditExport).checkLogs(workspace);
    const ok = logs.every((report) => report.ok);
    if (asJson) yield* json({ ok, logs });
    else yield* Effect.forEach(logs.length > 0 ? logs.flatMap(logLines) : ["There is no audit log yet."], (line) => Console.log(line), { discard: true });
    return ok ? EXIT.OK : EXIT.FAILED;
  });

const exportAudit = (workspace: string, options: PolicyFlags) =>
  Effect.gen(function* () {
    const audit = yield* AuditExport;
    const sinceMs = options.since === undefined ? undefined : yield* dayStart("since", options.since);
    const untilStart = options.until === undefined ? undefined : yield* dayStart("until", options.until);
    const untilMs = untilStart === undefined ? undefined : new Date(untilStart).setDate(new Date(untilStart).getDate() + 1);
    const entries = yield* audit.entries({
      ...(options.all ? {} : { workspace }),
      ...(sinceMs === undefined ? {} : { sinceMs }),
      ...(untilMs === undefined ? {} : { untilMs }),
    });
    const broken = (yield* audit.checkLogs(options.all ? undefined : workspace)).filter((report) => !report.ok);
    yield* Effect.forEach(broken.flatMap(logLines), (line) => Console.error(line), { discard: true });
    const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const bundle = yield* audit.sign(entries, {
      createdAt, workspace: options.all ? null : workspace, since: options.since ?? null, until: options.until ?? null,
    }, options.key);
    const text = JSON.stringify(bundle, null, 2);
    if (options.out === undefined) yield* Console.log(text);
    else {
      yield* audit.write(options.out, `${text}\n`);
      yield* Console.log(`Wrote ${bundle.count} audit entries to ${options.out}; key ${bundle.keyId.slice(0, 16)}, head ${bundle.head.slice(0, 16)}.`);
    }
    return EXIT.OK;
  });

const reportLines = (report: VerifyReport): string[] => [
  report.ok ? `Audit export is valid: ${report.count} entries, head ${report.head.slice(0, 16)}, key ${report.keyId.slice(0, 16)}.` : "Audit export is NOT valid.",
  ...report.problems.map((problem) => `- ${problem}`),
  ...(report.ok && !report.pinned ? ["The key is the one in the file. Give --public-key <file> to check it is the key you trust."] : []),
];

const verify = (file: string, publicKey: string | undefined, asJson: boolean) =>
  Effect.gen(function* () {
    const audit = yield* AuditExport;
    const report = yield* audit.verify(yield* audit.readBundle(file), publicKey);
    if (asJson) yield* json(report);
    else yield* Effect.forEach(reportLines(report), (line) => Console.log(line), { discard: true });
    return report.ok ? EXIT.OK : EXIT.FAILED;
  });

export const policy = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, PolicyOptions);
    const [name = "show", ...rest] = positional;
    if (!isSubcommand(name)) return yield* usage(`Unknown policy command "${name}". Use ${SUBCOMMANDS.join(", ")}.`);
    switch (name) {
      case "show":
        return yield* show(workspace, options.json === true);
      case "check":
        return yield* check(workspace, rest, options.json === true);
      case "export":
        return yield* exportAudit(workspace, options);
      case "verify":
        return yield* rest[0] === undefined
          ? verifyLogs(options.all ? undefined : workspace, options.json === true)
          : verify(rest[0], options["public-key"], options.json === true);
    }
  });

export const layer = Layer.mergeAll(AuditExportLive, SettingsLive, TeamPolicyLive, WorkspaceOnGit);
