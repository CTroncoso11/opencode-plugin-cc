import { Layer } from "effect";
import { CompanionConfigLive } from "./services/CompanionConfig.ts";
import { JobHealerLive } from "./services/JobHealer.ts";
import { OpenCodeLive } from "./services/OpenCode.ts";
import { ProcessLive } from "./services/Process.ts";
import { StateStoreLive } from "./services/StateStore.ts";
import { WorkspaceLive } from "./services/Workspace.ts";

/** The services of a companion process, backed by the real system. */
export const CompanionLive = Layer.mergeAll(
  CompanionConfigLive,
  JobHealerLive,
  OpenCodeLive,
  ProcessLive,
  StateStoreLive,
  WorkspaceLive,
);
