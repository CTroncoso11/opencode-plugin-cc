// Child process for the concurrency tests: adds to a counter in the state of a workspace, under the state lock.

import { updateState, upsertJob } from "../../../../plugins/opencode/src/lib/state.ts";

const [workspace = "", rounds = "0", tag = "w"] = process.argv.slice(2);
for (let i = 0; i < Number(rounds); i++) {
  updateState(workspace, (state) => {
    const counter = typeof state["counter"] === "number" ? state["counter"] : 0;
    state["counter"] = counter + 1;
  });
  upsertJob(workspace, { id: `${tag}-${i}`, status: "completed" });
}
