import process from "node:process";

import { usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { configuredModel, MODEL_ENV } from "../lib/config.mjs";
import { isServerRunning, discoverServer, connect, parseModel, validateModel } from "../lib/opencode-server.mjs";
import { stateRoot, updatePluginConfig } from "../lib/state.mjs";

export const schema = {
  valueOptions: ["set-model"],
  booleanOptions: ["json", "unset-model"],
};

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);

  if (options["set-model"] !== undefined && options["unset-model"]) {
    throw usageError("Use either --set-model or --unset-model, not both.");
  }
  if (options["set-model"] !== undefined) {
    const model = String(options["set-model"]);
    parseModel(model);
    if (await isServerRunning()) await validateModel(await connect({ start: false, cwd: workspace }), model);
    updatePluginConfig((config) => {
      config.model = model;
    });
  } else if (options["unset-model"]) {
    updatePluginConfig((config) => {
      delete config.model;
    });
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

  const defaultModel = configuredModel(undefined);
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
}
