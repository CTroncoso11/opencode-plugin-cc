import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { Effect, Exit, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { policy } from "../../plugins/opencode/src/core/commands/policy.ts";
import { CONFIG_DEFAULTS } from "../../plugins/opencode/src/core/domain/config.ts";
import { AuditBundle, type TeamState } from "../../plugins/opencode/src/core/domain/policy.ts";
import { exitCodeOf, StateError, UsageError } from "../../plugins/opencode/src/core/errors.ts";
import { AuditExport } from "../../plugins/opencode/src/core/services/AuditExport.ts";
import { TeamPolicy } from "../../plugins/opencode/src/core/services/TeamPolicy.ts";
import type { LogReport } from "../../plugins/opencode/src/lib/audit-log-chain.ts";
import { keyIdOf, signBundle, verifyBundle, type SigningKey } from "../../plugins/opencode/src/lib/audit-chain.ts";
import type { JsonRecord } from "../../plugins/opencode/src/lib/json.ts";
import { jsonField } from "../support.ts";
import { makeWorld, run, WORKSPACE } from "./fakes.ts";

const NOW = Date.UTC(2026, 5, 1, 12);

const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
const PUBLIC_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const KEY: SigningKey = {
  privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  publicPem: PUBLIC_PEM,
  keyId: keyIdOf(PUBLIC_PEM),
};

interface Recorded {
  readonly filters: Array<unknown>;
  readonly written: Array<{ readonly file: string; readonly text: string }>;
  readonly keys: Array<string | undefined>;
}

const NO_TEAM: TeamState = { file: `${WORKSPACE}/.opencode/team.json`, found: false, settings: {}, enforce: [], overridden: [], problems: [] };

function policyLayers(options: { readonly entries?: ReadonlyArray<JsonRecord>; readonly team?: TeamState; readonly files?: Record<string, string>; readonly logs?: ReadonlyArray<LogReport> } = {}) {
  const recorded: Recorded = { filters: [], written: [], keys: [] };
  const exportLayer = Layer.succeed(AuditExport, {
    entries: (filter) => Effect.sync(() => {
      recorded.filters.push(filter);
      return options.entries ?? [];
    }),
    sign: (entries, meta, keyFile) => Effect.sync(() => {
      recorded.keys.push(keyFile);
      return signBundle(entries, meta, KEY);
    }).pipe(Effect.flatMap((bundle) => (keyFile === "bad.pem" ? Effect.fail(new UsageError({ message: "no key" })) : Effect.succeed(bundle)))),
    verify: (bundle) => Effect.succeed(verifyBundle(bundle)),
    checkLogs: () => Effect.succeed(options.logs ?? []),
    readBundle: (file) => {
      const text = options.files?.[file];
      return text === undefined ? Effect.fail(new UsageError({ message: `Cannot read ${file}` })) : Effect.succeed(parseBundle(text));
    },
    write: (file, text) => (file === "/readonly" ? Effect.fail(new StateError({ message: "Cannot write" })) : Effect.sync(() => void recorded.written.push({ file, text }))),
  });
  const teamLayer = Layer.succeed(TeamPolicy, { load: () => Effect.succeed(options.team ?? NO_TEAM) });
  return { recorded, layers: Layer.mergeAll(exportLayer, teamLayer) };
}

const parseBundle = (text: string): AuditBundle => Schema.decodeUnknownSync(AuditBundle)(JSON.parse(text));

const ENTRIES: JsonRecord[] = [{ ts: "2026-05-31T10:00:00.000Z", jobId: "task-a", costUSD: 1 }];

test("policy export signs the entries with the clock's time and writes the file", async () => {
  const { recorded, layers } = policyLayers({ entries: ENTRIES });
  const { layer } = makeWorld();
  const out = await run(Effect.andThen(TestClock.setTime(NOW), policy(["export", "--out", "/tmp/a.json", "--since", "2026-05-01", "--until", "2026-05-31", "--key", "k.pem"])).pipe(Effect.provide(layers)), layer);
  assert.equal(out.value, 0);
  assert.match(out.stdout.join("\n"), new RegExp(`^Wrote 1 audit entries to /tmp/a\\.json; key ${KEY.keyId.slice(0, 16)}, head [0-9a-f]{16}\\.$`));
  const bundle = parseBundle(recorded.written[0]?.text ?? "{}");
  assert.equal(bundle.createdAt, new Date(NOW).toISOString());
  assert.deepEqual([bundle.workspace, bundle.since, bundle.until, recorded.keys], [WORKSPACE, "2026-05-01", "2026-05-31", ["k.pem"]]);
  assert.equal(verifyBundle(bundle).ok, true);
  assert.deepEqual(recorded.filters, [{ workspace: WORKSPACE, sinceMs: new Date(2026, 4, 1).getTime(), untilMs: new Date(2026, 5, 1).getTime() }]);
});

test("policy export --all prints the bundle and reads every workspace", async () => {
  const { recorded, layers } = policyLayers({ entries: ENTRIES });
  const { layer } = makeWorld();
  const out = await run(policy(["export", "--all"]).pipe(Effect.provide(layers)), layer);
  assert.equal(jsonField(out.stdout.join("\n"), "workspace"), null);
  assert.deepEqual(recorded.filters, [{}]);
  assert.deepEqual(recorded.written, []);
});

for (const [argv, pattern] of [
  [["export", "--since", "2026-02-30"], /--since needs a date as YYYY-MM-DD/],
  [["export", "--until", "soon"], /--until needs a date/],
  [["export", "--key", "bad.pem"], /no key/],
  [["verify", "missing.json"], /Cannot read missing\.json/],
  [["check"], /needs one or more paths/],
  [["bogus"], /Unknown policy command "bogus"/],
] as const) {
  test(`policy ${argv.join(" ")} is a usage error`, async () => {
    const { layers } = policyLayers();
    const { layer } = makeWorld();
    const out = await run(Effect.exit(policy(argv).pipe(Effect.provide(layers))), layer);
    const failure = Exit.findErrorOption(out.value);
    assert.equal(failure._tag === "Some" ? exitCodeOf(failure.value) : undefined, 3);
    assert.match(failure._tag === "Some" ? failure.value.message : "", pattern);
  });
}

test("policy export fails with exit 1 when the file cannot be written", async () => {
  const { layers } = policyLayers();
  const { layer } = makeWorld();
  const out = await run(Effect.exit(policy(["export", "--out", "/readonly"]).pipe(Effect.provide(layers))), layer);
  const failure = Exit.findErrorOption(out.value);
  assert.equal(failure._tag === "Some" ? exitCodeOf(failure.value) : undefined, 1);
});

test("policy verify without a file checks the live log", async () => {
  const { layer } = makeWorld();
  const none = await run(policy(["verify"]).pipe(Effect.provide(policyLayers().layers)), layer);
  assert.deepEqual([none.value, none.stdout], [0, ["There is no audit log yet."]]);
  const good: LogReport = { file: "a.jsonl", ok: true, count: 2, unprotected: 3, problems: [] };
  const bad: LogReport = { file: "b.jsonl", ok: false, count: 1, unprotected: 0, problems: ["line 1 was changed"] };
  const out = await run(policy(["verify", "--all"]).pipe(Effect.provide(policyLayers({ logs: [good, bad] }).layers)), layer);
  assert.equal(out.value, 1);
  assert.deepEqual(out.stdout, [
    "Audit log a.jsonl is intact: 2 chained line(s).", "3 older line(s) are from before the chain and cannot be checked.",
    "Audit log b.jsonl was changed outside the plugin.", "- line 1 was changed",
  ]);
});

test("policy verify exits 0 for a good file and 1 for a changed one", async () => {
  const bundle = signBundle(ENTRIES, { createdAt: "2026-06-01T00:00:00.000Z", workspace: null, since: null, until: null }, KEY);
  const changed = { ...bundle, entries: bundle.entries.map((link) => ({ ...link, entry: { ...link.entry, costUSD: 5 } })) };
  const { layers } = policyLayers({ files: { "good.json": JSON.stringify(bundle), "bad.json": JSON.stringify(changed) } });
  const { layer } = makeWorld();
  const good = await run(policy(["verify", "good.json"]).pipe(Effect.provide(layers)), layer);
  assert.equal(good.value, 0);
  assert.match(good.stdout.join("\n"), /Audit export is valid: 1 entries.*\nThe key is the one in the file/);
  const bad = await run(policy(["verify", "bad.json"]).pipe(Effect.provide(layers)), layer);
  assert.equal(bad.value, 1);
  assert.match(bad.stdout.join("\n"), /NOT valid\.\n- entry 0 was changed/);
  const asJson = await run(policy(["verify", "bad.json", "--json"]).pipe(Effect.provide(layers)), layer);
  assert.equal(jsonField(asJson.stdout.join("\n"), "ok"), false);
});

test("policy show lists the team file, what it enforces and the rules in force", async () => {
  const team: TeamState = { file: "/work/repo/.opencode/team.json", found: true, settings: {}, enforce: ["approvalRules"], overridden: ["budgets.weeklyUSD"], problems: ["settings.billing is not a setting a team file may set"] };
  const { layers } = policyLayers({ team });
  const { layer } = makeWorld({ config: { ...CONFIG_DEFAULTS, approvalRules: [{ path: "infra/**", action: "deny" }] } });
  const out = await run(policy(["show"]).pipe(Effect.provide(layers)), layer);
  assert.deepEqual(out.stdout, [
    "Team file: /work/repo/.opencode/team.json",
    "Enforced: approvalRules",
    "Overridden by the team: your value of budgets.weeklyUSD is ignored.",
    "Problem: settings.billing is not a setting a team file may set",
    "Approval rules:",
    "- infra/**: deny",
  ]);
  const none = await run(policy([]).pipe(Effect.provide(policyLayers().layers)), makeWorld().layer);
  assert.deepEqual(none.stdout, [`Team file: none (${NO_TEAM.file})`, "Approval rules: none"]);
});

test("policy check says what the rules do with each path", async () => {
  const { layers } = policyLayers();
  const { layer } = makeWorld({ config: { ...CONFIG_DEFAULTS, approvalRules: [{ path: "migrations/**", action: "ask" }] } });
  const out = await run(policy(["check", "migrations/1.sql", "a.ts", "--json"]).pipe(Effect.provide(layers)), layer);
  assert.deepEqual(JSON.parse(out.stdout.join("\n")), { results: [
    { path: "migrations/1.sql", decision: "ask", rule: true },
    { path: "a.ts", decision: "allow", rule: false },
  ] });
});
