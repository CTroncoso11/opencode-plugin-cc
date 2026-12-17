import { setTimeout as delay } from "node:timers/promises";
import { commandContext } from "../lib/cli.mjs";
import { errorText } from "../lib/errors.mjs";
import { resolveOpencodeBinary, getOpencodeVersion } from "../lib/process.mjs";
import { isServerRunning, connect, serverVersion } from "../lib/opencode-server.mjs";
import { loadState, updateState } from "../lib/state.mjs";
import { renderSetup } from "../lib/render.mjs";
import { compareServerVersion } from "../lib/version-check.mjs";
import { resetGateBaseline } from "../lib/review-gate.mjs";

const PROVIDER_RETRY_MS = Number(process.env.OPENCODE_SETUP_RETRY_MS) || 1_500;

export const schema = {
  booleanOptions: ["json", "enable-review-gate", "disable-review-gate"],
};

/**
 * Connect and list the configured providers. A server that is down, still
 * starting, or still loading a new folder (which lists no providers) gets one
 * more try after a short wait; a second failure is reported.
 * @param {string} workspace
 * @returns {Promise<{ providers: string[], providersError: string|null }>}
 */
async function listProviders(workspace) {
  let error;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await delay(PROVIDER_RETRY_MS);
    try {
      const client = await connect({ start: false, cwd: workspace });
      const providers = (await client.listProviders()).data.map((p) => p.id);
      if (providers.length === 0 && attempt === 0) continue;
      return { providers, providersError: null };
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
  let providers = { providers: [], providersError: null };
  let compat = compareServerVersion(null);

  if (installed) {
    serverRunning = await isServerRunning();
    providers = await listProviders(workspace);
    if (!serverRunning && providers.providersError === null) serverRunning = await isServerRunning();
    compat = compareServerVersion(await serverVersion({ anyVersion: !serverRunning }));
  }

  let reviewGate;
  if (options["enable-review-gate"] || options["disable-review-gate"]) {
    reviewGate = !!options["enable-review-gate"];
    updateState(workspace, (state) => {
      state.config = { ...state.config, reviewGate };
    });
    if (reviewGate) await resetGateBaseline(workspace);
  } else {
    reviewGate = loadState(workspace).config?.reviewGate ?? false;
  }

  const status = {
    installed, version, serverRunning,
    serverVersion: compat.serverVersion,
    clientVersion: compat.clientVersion,
    versionWarning: compat.warning,
    ...providers,
    reviewGate,
  };
  console.log(options.json ? JSON.stringify(status, null, 2) : renderSetup(status));
}
