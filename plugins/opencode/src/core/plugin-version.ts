import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { pluginRoot } from "../lib/plugin-paths.ts";
import { readManifest, type InstalledPlugin } from "./domain/update.ts";
import { attempt, CommandFailedError, type CompanionFailure } from "./errors.ts";

/** The installed plugin's version and repository, from its plugin.json. */
export const installedPlugin: Effect.Effect<InstalledPlugin, CompanionFailure> = attempt(
  () => fs.readFileSync(path.join(pluginRoot(), ".claude-plugin", "plugin.json"), "utf8"),
).pipe(
  Effect.flatMap((text) => {
    const manifest = readManifest(text);
    return manifest ? Effect.succeed(manifest) : Effect.fail(new CommandFailedError({ message: "The installed plugin.json has no version." }));
  }),
);
