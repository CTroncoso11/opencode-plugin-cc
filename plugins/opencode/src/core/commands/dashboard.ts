import path from "node:path";
import { Clock, Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { buildDashboard, renderDashboardHtml } from "../domain/dashboard.ts";
import { DashboardOptions } from "../domain/ux-flags.ts";
import { openTarget } from "../open-target.ts";
import { CompanionConfigLive } from "../services/CompanionConfig.ts";
import { ProcessLive } from "../services/Process.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { writeTextFile } from "../text-file.ts";
import { startOfDay } from "../time.ts";
import { reportRange } from "./cost.ts";

const DEFAULT_DAYS = "30";
const DASHBOARD_FILE = "dashboard.html";

export const dashboard = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, DashboardOptions);
    const { fromMs, days } = yield* reportRange({ days: options.days ?? DEFAULT_DAYS, since: undefined }, yield* startOfDay);
    const toMs = yield* Clock.currentTimeMillis;
    const store = yield* StateStore;
    const all = options.all === true;
    const states = all ? yield* store.listWorkspaces : [{ workspace, jobs: (yield* store.load(workspace)).jobs }];
    const stats = buildDashboard(
      states.flatMap((state) => state.jobs.map((job) => ({ workspace: state.workspace, job }))),
      { fromMs, toMs: toMs + 1, days, scope: all ? "all workspaces" : workspace },
    );
    if (options.json) {
      yield* Console.log(JSON.stringify(stats));
      return EXIT.OK;
    }
    const file = yield* writeTextFile(
      options.out === undefined ? path.join(yield* store.stateRoot(workspace), DASHBOARD_FILE) : path.resolve(workspace, options.out),
      renderDashboardHtml(stats),
    );
    const opening = options["no-open"] !== true;
    if (opening) yield* openTarget(file);
    yield* Console.log(`${opening ? "Opened" : "Wrote"} the dashboard: ${file}`);
    return EXIT.OK;
  });

export const layer = Layer.mergeAll(StateStoreWithLock, WorkspaceOnGit, ProcessLive, CompanionConfigLive);
