// The per-command routing table that `models` and `config` print, and the
// services both commands run with.

import { Effect, Layer } from "effect";
import { ROUTED_COMMANDS, type Config, type ModelChoice, type RoutedCommand } from "./domain/config.ts";
import { OpenCodeLive } from "./services/OpenCode.ts";
import { Settings, SettingsLive } from "./services/Settings.ts";
import { WorkspaceOnGit } from "./services/Workspace.ts";

/** One line of the routing table: the model a command runs with, and why. */
export interface RoutingRow {
  readonly command: RoutedCommand;
  readonly model: string | null;
  readonly source: string;
  readonly profile: string | null;
}

const routingRow = (command: RoutedCommand, { model, source, profile }: ModelChoice): RoutingRow =>
  ({ command, model: model ?? null, source, profile });

/** The model of every routed command in a workspace. */
export const routingTable = (workspace: string) =>
  Effect.gen(function* () {
    const settings = yield* Settings;
    return yield* Effect.forEach(ROUTED_COMMANDS, (command) =>
      settings.model(undefined, { workspace, command }).pipe(Effect.map((choice) => routingRow(command, choice))));
  });

/** Markdown lines for profiles, per-command models and the escalate list. */
export function routingTableLines(config: Pick<Config, "escalate" | "profiles">, rows: ReadonlyArray<RoutingRow>): string[] {
  const lines = ["### Model routing", ""];
  for (const row of rows) {
    const via = row.profile ? `profile ${row.profile}, ` : "";
    lines.push(`- ${row.command}: ${row.model ?? "(agent default)"} [${via}${row.source}]`);
  }
  const profiles = Object.entries(config.profiles);
  lines.push("", "Profiles:");
  if (profiles.length === 0) lines.push("- (none) Add one with: config --set profiles.<name>=<provider/model>");
  for (const [name, model] of profiles) lines.push(`- ${name} = ${model}`);
  lines.push("", `Escalate list: ${config.escalate.length > 0 ? config.escalate.join(" -> ") : "(none)"}`);
  return lines;
}

/** The services of `models` and `config`. */
export const layer = Layer.mergeAll(OpenCodeLive, SettingsLive, WorkspaceOnGit);
