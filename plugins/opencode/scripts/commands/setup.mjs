import { setTimeout as delay } from "node:timers/promises";
import { commandContext } from "../lib/cli.mjs";
import { errorText } from "../lib/errors.mjs";
import { resolveOpencodeBinary, getOpencodeVersion } from "../lib/process.mjs";
import { isServerRunning, connect } from "../lib/opencode-server.mjs";
import { loadState, updateState } from "../lib/state.mjs";
import { renderSetup } from "../lib/render.mjs";
import { checkServerVersion } from "../lib/version-check.mjs";

const PROVIDER_RETRY_MS = Number(process.env.OPENCODE_SETUP_RETRY_MS) || 1_500;

export const schema = {
  booleanOptions: ["json", "enable-review-gate", "disable-review-gate"],
};

/**
 * Connect and list the configured providers. A server that is still starting
 * (or still loading a new folder, which lists no providers) gets one more try
 * after a short wait; a second failure is reported.
 * @param {string} workspace
 */
async function inspectServer(workspace) {
  let error;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await delay(PROVIDER_RETRY_MS);
    try {
      const client = await connect({ start: false, cwd: workspace });
      const providers = (await client.listProviders()).data.map((p) => p.id);
      if (providers.length === 0 && attempt === 0) continue;
      return { providers, providersError: null, ...await checkServerVersion(client) };
    } catch (err) {
      error = err;
    }
  }
  return { providers: [], providersError: errorText(error) };
}

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);

  const installed = resolveOpencodeBinary() !== null;
  const version = installed ? await getOpencodeVersion() : null;

  let serverRunning = false;
  let server = { providers: [] };

  if (installed) {
    serverRunning = await isServerRunning();
    if (serverRunning) server = await inspectServer(workspace);
  }

  let reviewGate;
  if (options["enable-review-gate"] || options["disable-review-gate"]) {
    reviewGate = !!options["enable-review-gate"];
    updateState(workspace, (state) => {
      state.config = { ...state.config, reviewGate };
    });
  } else {
    reviewGate = loadState(workspace).config?.reviewGate ?? false;
  }

  const status = {
    installed, version, serverRunning,
    serverVersion: server.serverVersion ?? null,
    clientVersion: server.clientVersion ?? null,
    versionWarning: server.warning ?? null,
    providers: server.providers,
    providersError: server.providersError ?? null,
    reviewGate,
  };
  console.log(options.json ? JSON.stringify(status, null, 2) : renderSetup(status));
}
