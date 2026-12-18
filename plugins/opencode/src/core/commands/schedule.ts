import fs from "node:fs";
import path from "node:path";
import { Console, Effect, Option } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { pluginRoot } from "../../lib/plugin-paths.ts";
import { stateRoot } from "../../lib/state.ts";
import { commandInput } from "../cli.ts";
import { ScheduleOptions } from "../domain/integrations.ts";
import {
  clock, defaultScheduler, installation, isDay, isScheduler, launcherScript, msysPath, parseTime, windowsShell, PRESETS, SCHEDULERS, type Day, type Installation,
} from "../domain/schedule.ts";
import { attempt, UsageError } from "../errors.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

/** What `schedule <preset> --json` prints. */
export interface ScheduleOutput extends Installation {
  readonly name: string;
  readonly preset: string;
  readonly when: string;
  readonly promptFile: string;
  readonly launcher: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

const forwardSlashes = (file: string): string => file.replace(/\\/g, "/");

const usage = (message: string) => new UsageError({ message });

const presetList = (): string =>
  Object.entries(PRESETS).map(([name, preset]) => `- ${name}: ${preset.description} (default ${preset.day ?? "every day"} at ${preset.at})`).join("\n");

/**
 * Write the prompt and the launcher of a scheduled task into the workspace's
 * state folder and print how to install it with a scheduler. Nothing is
 * installed: a schedule is the user's decision.
 */
export const schedule = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, ScheduleOptions);
    const presetName = positional[0];
    if (presetName === undefined || presetName === "list") {
      yield* Console.log(`## Scheduled task presets\n\n${presetList()}\n\nUsage: schedule <preset> [--scheduler ${SCHEDULERS.join("|")}] [--at HH:MM] [--day mon..sun] [--verify "<cmd>"]`);
      return EXIT.OK;
    }
    const preset = Object.hasOwn(PRESETS, presetName) ? PRESETS[presetName] : undefined;
    if (!preset) return yield* usage(`Unknown preset "${presetName}". Presets:\n${presetList()}`);
    const scheduler = options.scheduler ?? defaultScheduler(process.platform);
    if (!isScheduler(scheduler)) return yield* usage(`--scheduler needs one of ${SCHEDULERS.join(", ")}, not "${scheduler}".`);
    const time = yield* Option.match(parseTime(options.at ?? preset.at), {
      onNone: () => Effect.fail(usage(`--at needs a time as HH:MM, not "${options.at ?? ""}".`)),
      onSome: Effect.succeed,
    });
    const dayName = options.day ?? preset.day;
    if (dayName !== null && !isDay(dayName)) return yield* usage(`--day needs mon, tue, wed, thu, fri, sat or sun, not "${dayName}".`);
    const day: Day | null = dayName;
    const name = options.name ?? presetName;
    if (!NAME.test(name)) return yield* usage(`--name needs lowercase letters, digits and dashes, not "${name}".`);

    const folder = path.join(stateRoot(workspace), "schedules");
    const promptFile = forwardSlashes(path.join(folder, `${name}.md`));
    const launcher = forwardSlashes(path.join(folder, `${name}.sh`));
    const runScript = forwardSlashes(path.join(pluginRoot(), "scripts", "run.sh"));
    const windows = process.platform === "win32";
    const searchPath = process.env["PATH"];
    const input = {
      runScript, workspace: forwardSlashes(workspace), promptFile, name, title: preset.title, model: options.model, maxCost: options["max-cost"], verify: options.verify,
      path: searchPath !== undefined && windows ? msysPath(searchPath) : searchPath,
      shell: windows ? "/usr/bin/sh" : undefined,
    };
    yield* attempt(() => {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(promptFile, `${preset.prompt}\n`, "utf8");
      fs.writeFileSync(launcher, launcherScript(input), "utf8");
    });
    const when = `${day === null ? "every day" : `every ${day}`} at ${clock(time)}`;
    const output: ScheduleOutput = {
      name, preset: presetName, when, promptFile, launcher,
      ...installation(scheduler, {
        name, launcher, workspace, time, day, title: preset.title, prompt: preset.prompt,
        windowsShell: windows ? windowsShell(searchPath ?? "", fs.existsSync) : undefined,
      }),
    };
    yield* Console.log(options.json ? JSON.stringify(output, null, 2) : [
      `## ${preset.title}: ${when} (${scheduler})`, "",
      `- Prompt: ${promptFile} (edit it to change the task)`, `- Launcher: ${launcher}`, "",
      ...output.install, "", "To remove it:", ...output.uninstall,
      "", `Each run starts an isolated OpenCode job tagged "scheduled". See them with: status --tag scheduled`,
    ].join("\n"));
    return EXIT.OK;
  });

export const layer = WorkspaceOnGit;
