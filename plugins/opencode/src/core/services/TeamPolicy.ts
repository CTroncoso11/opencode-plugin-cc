import { Context, Effect, Layer } from "effect";
import { getScopeConfig, invalidSettings } from "../../lib/config.ts";
import { recordOf } from "../../lib/json.ts";
import { overriddenByTeam, readTeamLayer, teamFilePath } from "../../lib/team-config.ts";
import type { TeamState } from "../domain/policy.ts";

/** The team file of a repository: what it sets, what it enforces, and where the user's own settings differ. */
export class TeamPolicy extends Context.Service<TeamPolicy, {
  readonly load: (workspace: string) => Effect.Effect<TeamState>;
}>()("opencode/TeamPolicy") {}

export const TeamPolicyLive = Layer.succeed(TeamPolicy, {
  load: (workspace) => Effect.sync(() => {
    const global = recordOf(getScopeConfig("global"));
    const own = recordOf(getScopeConfig(workspace));
    const configFile = recordOf(own["team"])["configFile"] ?? recordOf(global["team"])["configFile"];
    const configured = typeof configFile === "string" ? configFile : undefined;
    const layer = readTeamLayer(workspace, configured);
    if (!layer) return { file: teamFilePath(workspace, configured), found: false, settings: {}, enforce: [], overridden: [], problems: [] };
    return {
      file: layer.file, found: true, settings: layer.settings, enforce: layer.enforce,
      overridden: overriddenByTeam({ ...global, ...own }, layer),
      problems: [...layer.problems, ...invalidSettings(layer.settings).map((key) => `settings.${key} has the wrong type and is ignored`)],
    };
  }),
});
