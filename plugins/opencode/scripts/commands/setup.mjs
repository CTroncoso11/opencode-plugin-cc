import { commandContext } from "../lib/cli.mjs";
import { resolveOpencodeBinary, getOpencodeVersion } from "../lib/process.mjs";
import { isServerRunning, connect } from "../lib/opencode-server.mjs";
import { loadState, updateState } from "../lib/state.mjs";
import { renderSetup } from "../lib/render.mjs";
import { resetGateBaseline } from "../lib/review-gate.mjs";

export const schema = {
  booleanOptions: ["json", "enable-review-gate", "disable-review-gate"],
};

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);

  const installed = resolveOpencodeBinary() !== null;
  const version = installed ? await getOpencodeVersion() : null;

  let serverRunning = false;
  let providers = [];

  if (installed) {
    serverRunning = await isServerRunning();

    if (serverRunning) {
      try {
        const client = await connect({ start: false, cwd: workspace });
        const providerList = await client.listProviders();
        providers = providerList.data.map((p) => p.id);
      } catch {
        // Server may not be fully ready
      }
    }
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

  const status = { installed, version, serverRunning, providers, reviewGate };
  console.log(options.json ? JSON.stringify(status, null, 2) : renderSetup(status));
}
