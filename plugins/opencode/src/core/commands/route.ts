// route: show how models are routed (settings, success rates), explain the
// model a task would get, detect and configure a local model server, and
// compare the verdicts of two reviews.

import fs from "node:fs";
import path from "node:path";
import { Console, Effect, Layer, Schema } from "effect";
import { resolveProfile } from "../../lib/config.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { isRecord } from "../../lib/json.ts";
import { routingCandidates } from "../../lib/routing-candidates.ts";
import { jobDataPath } from "../../lib/state.ts";
import { commandInput } from "../cli.ts";
import type { Config } from "../domain/config.ts";
import { RouteOptions, type RouteFlags } from "../domain/flags.ts";
import type { JobRecord } from "../domain/job.ts";
import { localModelRef, localProviderId, providerBlock, type LocalServer } from "../domain/local-server.ts";
import { chooseTaskModel, classifyTask, rateRows, type RateRow, type RouteChoice } from "../domain/routing.ts";
import { compareVerdicts, disagreementWarning, parseVerdict, Verdict, type Disagreement } from "../domain/verdict.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { writeJsonAtomic } from "../fs.ts";
import { requireJob } from "../job-lookup.ts";
import { legacy } from "../legacy.ts";
import { LocalServers, LocalServersLive } from "../services/LocalServers.ts";
import { RoutingStats, RoutingStatsWithLock } from "../services/RoutingStats.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";

const SUBCOMMANDS = ["status", "explain", "stats", "local", "compare"] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

const isSubcommand = (name: string): name is Subcommand => SUBCOMMANDS.some((known) => known === name);

const usage = (message: string) => new UsageError({ message });

const print = (options: RouteFlags, data: unknown, lines: ReadonlyArray<string>) =>
  Console.log(options.json ? JSON.stringify(data, null, 2) : lines.join("\n"));

const setting = (label: string, value: unknown): string => `- ${label}: ${value === undefined || value === null || value === "" ? "(unset)" : String(value)}`;

function settingsLines(config: Config): string[] {
  const { routing } = config;
  return [
    setting("Cheap-first", routing.cheapFirst ? "on" : "off"),
    setting("Cheap model", routing.cheapModel),
    setting("Local model ($0 tier, trivial tasks)", routing.localModel),
    setting("Review model, small diff", routing.reviewSmallModel),
    setting(`Review model, large or risky diff (${routing.reviewLargeLines ?? 400}+ lines)`, routing.reviewLargeModel),
    setting("Plan model", routing.planModel),
    setting("Build model", routing.buildModel),
    setting("Fallback on 429 or outage", (routing.fallback ?? []).join(" -> ")),
    setting("Adaptive routing", routing.adaptive ? "on" : "off"),
    setting("Disagreement warning", routing.warnDisagreement === false ? "off" : "on"),
    setting("Escalate list", config.escalate.join(" -> ")),
  ];
}

const status = (options: RouteFlags, workspace: string) =>
  Effect.gen(function* () {
    const config = yield* (yield* Settings).get(workspace);
    yield* print(options, { workspace, routing: config.routing, escalate: config.escalate }, ["## Model Routing", "", ...settingsLines(config)]);
    return EXIT.OK;
  });

const explainedModel = (config: Config, choice: RouteChoice): string => {
  const { model } = resolveProfile(choice.model, config.profiles);
  return model ?? "(agent default)";
};

const explain = (options: RouteFlags, workspace: string, positional: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const prompt = positional.slice(1).join(" ").trim();
    if (!prompt) return yield* usage("route explain needs the task text, for example: route explain \"fix the typo in the README\".");
    const settings = yield* Settings;
    const config = yield* settings.get(workspace);
    const current = yield* settings.model(undefined, { workspace, command: "task" });
    const profile = classifyTask(prompt);
    const stats = yield* (yield* RoutingStats).read;
    const choice = chooseTaskModel({
      routing: config.routing,
      profile,
      current: { model: current.model ?? null, explicit: false },
      planFirst: options["plan-first"] === true,
      building: options.approve === true,
      cheapFirst: options["cheap-first"] === true || config.routing.cheapFirst === true,
      candidates: routingCandidates(config, profile.trivial),
      stats,
    });
    const model = explainedModel(config, choice);
    yield* print(options, { task: profile, ...choice, model }, [
      "## Route Explained",
      "",
      `- Task type: ${profile.type}${profile.trivial ? " (trivial)" : ""}`,
      `- Model: ${model}`,
      `- Tier: ${choice.tier}`,
      `- Why: ${choice.reason}`,
    ]);
    return EXIT.OK;
  });

const rateLine = (row: RateRow): string =>
  `| ${row.model} | ${row.type} | ${row.ok} | ${row.failed} | ${Math.round(row.rate * 100)}% |`;

const stats = (options: RouteFlags) =>
  Effect.gen(function* () {
    const rows = rateRows(yield* (yield* RoutingStats).read);
    const table = rows.length === 0
      ? ["No outcomes recorded yet. Each finished task run adds one."]
      : ["| Model | Task type | Ok | Failed | Success |", "| --- | --- | --- | --- | --- |", ...rows.map(rateLine)];
    yield* print(options, { rows }, ["## Routing Success Rates", "", ...table]);
    return EXIT.OK;
  });

const serverLines = (server: LocalServer): string[] => [
  `- ${server.name} at ${server.baseUrl}: ${server.models.length > 0 ? server.models.join(", ") : "(no models listed)"}`,
];

const STARTING_HINT = [
  "No local model server answered on 127.0.0.1:8080 (llama.cpp), :11434 (Ollama) or :1234 (LM Studio).",
  "Start one, for example: llama-server -m <model.gguf> --port 8080, or: ollama serve. Then run: route local --configure.",
];

const OPENCODE_CONFIG = "opencode.json";

const readOpenCodeConfig = (file: string) =>
  Effect.try({
    try: (): Record<string, unknown> => {
      if (!fs.existsSync(file)) return {};
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!isRecord(parsed)) throw new Error(`${file} is not a JSON object.`);
      return parsed;
    },
    catch: (cause) => new UsageError({ message: `Cannot read ${file}: ${cause instanceof Error ? cause.message : String(cause)}` }),
  });

/** Add the server as an OpenCode provider and make its model the local tier. */
const configureLocal = (server: LocalServer, model: string, workspace: string) =>
  Effect.gen(function* () {
    const file = path.join(workspace, OPENCODE_CONFIG);
    const current = yield* readOpenCodeConfig(file);
    const providers = isRecord(current["provider"]) ? current["provider"] : {};
    yield* writeJsonAtomic(file, { ...current, provider: { ...providers, [localProviderId(server.name)]: providerBlock(server) } });
    const ref = localModelRef(server, model);
    yield* (yield* Settings).set(workspace, "routing.localModel", ref);
    return { file, ref };
  });

const local = (options: RouteFlags, workspace: string) =>
  Effect.gen(function* () {
    const servers = yield* (yield* LocalServers).detect();
    const server = servers.find((found) => found.models.length > 0) ?? servers[0];
    const lines = ["## Local Model Server", "", ...(servers.length === 0 ? STARTING_HINT : servers.flatMap(serverLines))];
    if (!server) {
      yield* print(options, { servers, configured: null }, lines);
      return EXIT.FAILED;
    }
    const model = options.model ?? server.models[0];
    if (!options.configure) {
      const next = model
        ? [`Run: route local --configure${options.model ? "" : ` (uses ${model})`}`, "It adds the server to opencode.json and sets routing.localModel; trivial tasks then cost $0."]
        : ["The server lists no model. Load one, then run route local --configure --model <id>."];
      yield* print(options, { servers, configured: null }, [...lines, "", ...next]);
      return EXIT.OK;
    }
    if (!model) return yield* usage("The server lists no model. Load one, or pass --model <id>.");
    const configured = yield* configureLocal(server, model, workspace);
    yield* print(options, { servers, configured }, [...lines, "", `Added provider ${localProviderId(server.name)} to ${configured.file}.`, `routing.localModel = ${configured.ref}`]);
    return EXIT.OK;
  });

const decodeVerdict = Schema.decodeUnknownOption(Verdict);

/** The verdict a job stored, else the one in its result text. */
function verdictOf(job: JobRecord, workspace: string): Verdict | null {
  const stored = decodeVerdict(isRecord(job["verdict"]) ? job["verdict"]["review"] : undefined);
  if (stored._tag === "Some") return stored.value;
  try {
    const data: unknown = JSON.parse(fs.readFileSync(jobDataPath(workspace, job.id), "utf8"));
    return isRecord(data) ? parseVerdict(String(data["rendered"] ?? data["summary"] ?? "")) : null;
  } catch {
    return null;
  }
}

const compare = (options: RouteFlags, workspace: string, positional: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const [, left, right] = positional;
    if (!left || !right) return yield* usage("route compare needs two jobs: route compare <job> <job>.");
    const [first, second] = yield* Effect.all([requireJob(left, workspace), requireJob(right, workspace)]);
    const verdicts = [verdictOf(first.job, first.workspace), verdictOf(second.job, second.workspace)] as const;
    const [a, b] = verdicts;
    if (!a || !b) {
      const missing = [a ? null : first.job.id, b ? null : second.job.id].filter(Boolean).join(", ");
      return yield* usage(`No verdict in ${missing}. A review job stores one; a task reports one when its prompt asks for the verdict block.`);
    }
    const found: Disagreement | null = compareVerdicts(a, b);
    const lines = found
      ? [`Disagreement: ${disagreementWarning(found, first.job.type === "task" ? "task" : "review", false)}`]
      : [`The reports agree: ${a.verdict} and ${b.verdict}.`];
    yield* print(options, { jobs: [first.job.id, second.job.id], verdicts, disagreement: found }, ["## Verdict Comparison", "", ...lines]);
    return found ? EXIT.FAILED : EXIT.OK;
  });

export const route = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Settings | RoutingStats | LocalServers | StateStore | Workspace> =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, RouteOptions);
    const name = positional[0] ?? "status";
    if (!isSubcommand(name)) return yield* usage(`Unknown route subcommand "${name}". Use ${SUBCOMMANDS.join(", ")}.`);
    switch (name) {
      case "status": return yield* status(options, workspace);
      case "explain": return yield* explain(options, workspace, positional);
      case "stats": return yield* stats(options);
      case "local": return yield* local(options, workspace);
      case "compare": return yield* compare(options, workspace, positional);
    }
  });

export const layer = Layer.mergeAll(SettingsLive, RoutingStatsWithLock, LocalServersLive, StateStoreWithLock, WorkspaceOnGit);
