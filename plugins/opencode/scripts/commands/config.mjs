import process from "node:process";

import { usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import {
  configuredModel, getConfig, getScopeConfig, parseConfigValue, resolveProfile, setConfigValue, settingSchema,
  GLOBAL_SCOPE, MODEL_ENV,
} from "../lib/config.mjs";
import { renderRouting, routingTable } from "../lib/model-routing.mjs";
import { isServerRunning, discoverServer, connect, parseModel, validateModel } from "../lib/opencode-server.mjs";
import { stateRoot } from "../lib/state.mjs";

const SCOPES = new Set(["global", "workspace"]);

export const schema = {
  valueOptions: ["set-model", "set", "unset", "scope"],
  booleanOptions: ["json", "unset-model"],
};

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);

  const changes = ["set-model", "unset-model", "set", "unset"].filter((key) => options[key] !== undefined);
  if (options["set-model"] !== undefined && options["unset-model"]) {
    throw usageError("Use either --set-model or --unset-model, not both.");
  }
  if (changes.length > 1) throw usageError(`Use one of --${changes.join(", --")} at a time.`);
  const scopeName = options.scope ?? "global";
  if (!SCOPES.has(scopeName)) throw usageError(`Unsupported --scope "${scopeName}". Use global or workspace.`);
  const scope = scopeName === "workspace" ? workspace : GLOBAL_SCOPE;

  const visibleProfiles = () => getConfig(scope === GLOBAL_SCOPE ? undefined : workspace).profiles;
  const checkModel = async (ref) => {
    const { model } = resolveProfile(ref, visibleProfiles());
    parseModel(model);
    const checked = await isServerRunning() && await validateModel(await connect({ start: false, cwd: workspace }), model);
    if (!checked) console.error(`opencode-companion config: could not read the OpenCode model list; "${model}" is saved without a check.`);
  };
  if (options["set-model"] !== undefined) {
    const ref = String(options["set-model"]);
    await checkModel(ref);
    setConfigValue(scope, "defaultModel", ref);
  } else if (options["unset-model"]) {
    setConfigValue(scope, "defaultModel", undefined);
  } else if (options.set !== undefined) {
    const raw = String(options.set);
    const eq = raw.indexOf("=");
    if (eq < 1) throw usageError("--set needs <setting>=<value>, for example --set budgets.dailyUSD=5.");
    const key = raw.slice(0, eq);
    const value = parseConfigValue(key, raw.slice(eq + 1));
    const { type } = settingSchema(key);
    if ((type === "model" || type === "modelId") && typeof value === "string" && (value.includes("/") || Object.hasOwn(visibleProfiles(), value))) {
      await checkModel(value);
    }
    setConfigValue(scope, key, value);
  } else if (options.unset !== undefined) {
    setConfigValue(scope, String(options.unset), undefined);
  }

  const envSpec = [
    [MODEL_ENV, "(unset)", "Default model for task and review (provider/model[#variant])"],
    ["OPENCODE_REQUEST_TIMEOUT_MS", "1800000", "Per-HTTP-request abort timeout"],
    ["OPENCODE_PROMPT_TIMEOUT_MS", "14400000", "Session completion timeout"],
    ["OPENCODE_COMPLETION_POLL_MS", "5000", "Watcher poll interval during sendPrompt"],
    ["OPENCODE_COMPANION_DATA", "(self-derived)", "Override for plugin data dir"],
    ["OPENCODE_SERVER_URL", "(discovered)", "Explicit V2 server URL (otherwise use the local service)"],
    ["OPENCODE_SERVER_PASSWORD", "(unset)", "HTTP Basic auth password"],
    ["OPENCODE_SERVER_USERNAME", "opencode", "HTTP Basic auth username"],
  ];
  const envRows = envSpec.map(([name, dflt, description]) => {
    const v = process.env[name];
    return {
      name,
      value: name === "OPENCODE_SERVER_PASSWORD" && v ? "(redacted)" : v ?? dflt,
      source: v != null ? "env" : "default",
      description,
    };
  });

  const defaultModel = configuredModel(undefined, { workspace });
  const endpoint = await discoverServer().catch(() => undefined);
  const serverUrl = endpoint?.url || "(not discovered)";
  const serverReachable = await isServerRunning();

  const out = {
    env: envRows,
    workspace,
    stateRoot: stateRoot(workspace),
    defaultModel: { value: defaultModel.model ?? null, source: defaultModel.source },
    permissions: "session-scoped; global config unchanged",
    server: { url: serverUrl, reachable: serverReachable },
    settings: getConfig(workspace),
    routing: routingTable(workspace),
    overrides: { global: getScopeConfig(GLOBAL_SCOPE), workspace: getScopeConfig(workspace) },
  };

  if (options.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log("## OpenCode Companion Config\n");
  console.log(`- Workspace: ${workspace}`);
  console.log(`- State dir: ${out.stateRoot}`);
  console.log(`- Default model: ${out.defaultModel.value ?? "(agent default)"} [${out.defaultModel.source}]`);
  console.log(`- Permissions: ${out.permissions}`);
  console.log(`- Server: ${serverUrl} (${serverReachable ? "reachable" : "unreachable"})`);
  console.log("\n### Environment variables\n");
  for (const r of envRows) {
    console.log(`- ${r.name} = ${r.value} [${r.source}] — ${r.description}`);
  }
  console.log(`\n${renderRouting(workspace).join("\n")}`);
  for (const [label, values] of [["Global settings", out.overrides.global], ["Workspace settings", out.overrides.workspace]]) {
    if (Object.keys(values).length === 0) continue;
    console.log(`\n### ${label}\n`);
    for (const [key, value] of Object.entries(values)) console.log(`- ${key} = ${JSON.stringify(value)}`);
  }
}
