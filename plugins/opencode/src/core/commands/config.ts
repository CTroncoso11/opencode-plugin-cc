import { Console, Effect, Layer, Option } from "effect";
import { MODEL_ENV, parseConfigValue, resolveProfile, settingSchema } from "../../lib/config.ts";
import { EXIT } from "../../lib/errors.ts";
import { routingLines } from "../../lib/model-routing.ts";
import { parseModel } from "../../lib/opencode-server.ts";
import { stateRoot } from "../../lib/state.ts";
import { commandInput } from "../cli.ts";
import { GLOBAL_SCOPE, type ConfigScope } from "../domain/config.ts";
import { ConfigOptions, type ConfigFlags } from "../domain/flags.ts";
import { UsageError } from "../errors.ts";
import { legacy } from "../legacy.ts";
import { OpenCode, OpenCodeLive } from "../services/OpenCode.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { routingTable } from "./models.ts";

/** One environment variable the companion reads, in `config` output. */
export interface EnvRow {
  readonly name: string;
  readonly value: string;
  readonly source: "env" | "default";
  readonly description: string;
}

const ENV_SPEC: ReadonlyArray<readonly [name: string, fallback: string, description: string]> = [
  [MODEL_ENV, "(unset)", "Default model for task and review (provider/model[#variant])"],
  ["OPENCODE_REQUEST_TIMEOUT_MS", "1800000", "Per-HTTP-request abort timeout"],
  ["OPENCODE_PROMPT_TIMEOUT_MS", "14400000", "Session completion timeout"],
  ["OPENCODE_COMPLETION_POLL_MS", "5000", "Watcher poll interval during sendPrompt"],
  ["OPENCODE_COMPANION_DATA", "(self-derived)", "Override for plugin data dir"],
  ["OPENCODE_SERVER_URL", "(discovered)", "Explicit V2 server URL (otherwise use the local service)"],
  ["OPENCODE_SERVER_PASSWORD", "(unset)", "HTTP Basic auth password"],
  ["OPENCODE_SERVER_USERNAME", "opencode", "HTTP Basic auth username"],
];

const SCOPES = new Set(["global", "workspace"]);
const CHANGES = ["set-model", "unset-model", "set", "unset"] as const;

export const envRows = (env: Readonly<Record<string, string | undefined>>): EnvRow[] =>
  ENV_SPEC.map(([name, fallback, description]) => {
    const value = env[name];
    return {
      name,
      value: name === "OPENCODE_SERVER_PASSWORD" && value ? "(redacted)" : value ?? fallback,
      source: value != null ? "env" : "default",
      description,
    };
  });

const fail = (message: string) => Effect.fail(new UsageError({ message }));

const scopeOf = (options: ConfigFlags, workspace: string) =>
  Effect.gen(function* () {
    const changes = CHANGES.filter((key) => options[key] !== undefined);
    if (options["set-model"] !== undefined && options["unset-model"]) {
      return yield* fail("Use either --set-model or --unset-model, not both.");
    }
    if (changes.length > 1) return yield* fail(`Use one of --${changes.join(", --")} at a time.`);
    const scopeName = options.scope ?? "global";
    if (!SCOPES.has(scopeName)) return yield* fail(`Unsupported --scope "${scopeName}". Use global or workspace.`);
    return scopeName === "workspace" ? workspace : GLOBAL_SCOPE;
  });

/** Check a model or profile against the service's model list; unchecked when it cannot be read. */
const checkModel = (ref: string, scope: ConfigScope, workspace: string) =>
  Effect.gen(function* () {
    const { profiles } = yield* (yield* Settings).get(scope === GLOBAL_SCOPE ? undefined : workspace);
    const model = resolveProfile(ref, profiles).model ?? ref;
    yield* legacy(() => parseModel(model));
    const checked = yield* (yield* OpenCode).checkModel(workspace, model);
    if (!checked) yield* Console.error(`opencode-companion config: could not read the OpenCode model list; "${model}" is saved without a check.`);
  });

const isModelSetting = (key: string, value: unknown, profiles: Readonly<Record<string, string>>): value is string => {
  const { type } = settingSchema(key);
  return (type === "model" || type === "modelId") && typeof value === "string" && (value.includes("/") || Object.hasOwn(profiles, value));
};

/** Apply the one change the options ask for, if any. */
const change = (options: ConfigFlags, scope: ConfigScope, workspace: string) =>
  Effect.gen(function* () {
    const settings = yield* Settings;
    if (options["set-model"] !== undefined) {
      const ref = options["set-model"];
      yield* checkModel(ref, scope, workspace);
      yield* settings.set(scope, "defaultModel", ref);
    } else if (options["unset-model"]) {
      yield* settings.set(scope, "defaultModel", undefined);
    } else if (options.set !== undefined) {
      const raw = options.set;
      const eq = raw.indexOf("=");
      if (eq < 1) return yield* fail("--set needs <setting>=<value>, for example --set budgets.dailyUSD=5.");
      const key = raw.slice(0, eq);
      const value = yield* legacy(() => parseConfigValue(key, raw.slice(eq + 1)));
      const { profiles } = yield* settings.get(scope === GLOBAL_SCOPE ? undefined : workspace);
      if (yield* legacy(() => isModelSetting(key, value, profiles))) yield* checkModel(String(value), scope, workspace);
      yield* settings.set(scope, key, value);
    } else if (options.unset !== undefined) {
      yield* settings.set(scope, options.unset, undefined);
    }
  });

export const config = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, ConfigOptions);
    const scope = yield* scopeOf(options, workspace);
    yield* change(options, scope, workspace);

    const settings = yield* Settings;
    const opencode = yield* OpenCode;
    const env = envRows(yield* Effect.sync(() => ({ ...process.env })));
    const defaultModel = yield* settings.model(undefined, { workspace });
    const [endpoint, serverReachable] = yield* Effect.all([opencode.serverUrl, opencode.serverRunning], { concurrency: 2 });
    const serverUrl = Option.getOrElse(endpoint, () => "(not discovered)");
    const merged = yield* settings.get(workspace);
    const routing = yield* routingTable(workspace);
    const out = {
      env,
      workspace,
      stateRoot: yield* Effect.sync(() => stateRoot(workspace)),
      defaultModel: { value: defaultModel.model ?? null, source: defaultModel.source },
      permissions: "session-scoped; global config unchanged",
      server: { url: serverUrl, reachable: serverReachable },
      settings: merged,
      routing,
      overrides: { global: yield* settings.scope(GLOBAL_SCOPE), workspace: yield* settings.scope(workspace) },
    };

    if (options.json) {
      yield* Console.log(JSON.stringify(out, null, 2));
      return EXIT.OK;
    }

    const lines = [
      "## OpenCode Companion Config\n",
      `- Workspace: ${workspace}`,
      `- State dir: ${out.stateRoot}`,
      `- Default model: ${out.defaultModel.value ?? "(agent default)"} [${out.defaultModel.source}]`,
      `- Permissions: ${out.permissions}`,
      `- Server: ${serverUrl} (${serverReachable ? "reachable" : "unreachable"})`,
      "\n### Environment variables\n",
      ...env.map((r) => `- ${r.name} = ${r.value} [${r.source}] — ${r.description}`),
      `\n${routingLines(merged, routing).join("\n")}`,
    ];
    for (const [label, values] of [["Global settings", out.overrides.global], ["Workspace settings", out.overrides.workspace]] as const) {
      if (Object.keys(values).length === 0) continue;
      lines.push(`\n### ${label}\n`, ...Object.entries(values).map(([key, value]) => `- ${key} = ${JSON.stringify(value)}`));
    }
    yield* Console.log(lines.join("\n"));
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(OpenCodeLive, SettingsLive, WorkspaceOnGit);
