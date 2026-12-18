// Runs in its own process: adds `count` jobs to one workspace and bumps a counter in the plugin config.

import { updatePluginConfig, upsertJob } from "../../../../plugins/opencode/src/lib/state.ts";

const [workspace = "", prefix = "w", countText = "0"] = process.argv.slice(2);
const count = Number.parseInt(countText, 10);

for (let i = 0; i < count; i++) {
  upsertJob(workspace, { id: `${prefix}-${i}`, status: "completed" });
  updatePluginConfig((config) => {
    const current = config["counter"];
    config["counter"] = (typeof current === "number" ? current : 0) + 1;
  });
}
