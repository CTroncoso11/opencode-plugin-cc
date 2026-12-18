import path from "node:path";
import { Option } from "effect";

export const SCHEDULERS = ["cron", "systemd", "schtasks", "claude"] as const;
export type Scheduler = (typeof SCHEDULERS)[number];

export const isScheduler = (value: string): value is Scheduler => SCHEDULERS.some((name) => name === value);

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Day = (typeof DAYS)[number];

export const isDay = (value: string): value is Day => DAYS.some((day) => day === value);

export interface Preset {
  readonly title: string;
  readonly description: string;
  readonly at: string;
  /** The weekday of a weekly run; null runs every day. */
  readonly day: Day | null;
  readonly prompt: string;
}

const COMMON_RULES = [
  "- Work only in this repository. Do not commit and do not push: leave the changes in the working tree.",
  "- Stop and report instead of guessing when the next step is unclear.",
];

export const PRESETS: Readonly<Record<string, Preset>> = {
  "deps-update": {
    title: "Nightly dependency update",
    description: "Update outdated dependencies, one risk level at a time, and keep the tests green.",
    at: "02:00",
    day: null,
    prompt: [
      "Update the dependencies of this project.",
      "",
      "1. List the outdated packages with the package manager of the project (npm, pnpm, yarn, pip, cargo, go).",
      "2. Update patch and minor versions first, then each major version on its own.",
      "3. After each update run the test suite and the type check. Undo an update that breaks them and list it as blocked.",
      "4. Read the changelog of a major update and adapt the code to its breaking changes.",
      "",
      "Report: the updated packages (old to new version), the blocked ones with the reason, and the test result.",
      "",
      ...COMMON_RULES,
    ].join("\n"),
  },
  "flaky-hunt": {
    title: "Weekly flaky-test hunt",
    description: "Run the test suite repeatedly, find tests that fail sometimes and fix their cause.",
    at: "03:00",
    day: "mon",
    prompt: [
      "Find and fix flaky tests in this project.",
      "",
      "1. Run the whole test suite at least 5 times. Note every test that passes in one run and fails in another.",
      "2. For each flaky test find the cause: shared state, time, ordering, network, random data, a race.",
      "3. Fix the cause. Do not retry, skip or delete the test, and do not raise a timeout to hide the problem.",
      "4. Run the fixed test 20 times to show it is stable.",
      "",
      "Report: each flaky test, its cause, the fix and the runs that prove it.",
      "",
      ...COMMON_RULES,
    ].join("\n"),
  },
};

export interface Time {
  readonly hour: number;
  readonly minute: number;
}

/** `HH:MM` on 24 hours. */
export function parseTime(text: string): Option.Option<Time> {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text.trim());
  return match?.[1] && match[2] ? Option.some({ hour: Number(match[1]), minute: Number(match[2]) }) : Option.none();
}

const pad = (value: number): string => String(value).padStart(2, "0");

export const clock = ({ hour, minute }: Time): string => `${pad(hour)}:${pad(minute)}`;

const quote = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;

export interface LauncherInput {
  readonly runScript: string;
  readonly workspace: string;
  readonly promptFile: string;
  readonly name: string;
  readonly title: string;
  readonly model?: string | undefined;
  readonly maxCost?: string | undefined;
  readonly verify?: string | undefined;
  /** The PATH to run with, in sh form: cron and schtasks start with a minimal one that lacks node and opencode. */
  readonly path?: string | undefined;
  /** The sh that runs run.sh; on Windows Git's own /usr/bin/sh, as the Windows PATH may not name it. */
  readonly shell?: string | undefined;
}

export const SCHEDULED_TAG = "scheduled";

/** The `task` call a scheduler runs: unattended, in its own worktree, labelled for `status --tag scheduled`. */
export function taskArguments(input: LauncherInput): ReadonlyArray<string> {
  return [
    "task", "--background", "--isolate", "--unattended", "--cwd", input.workspace, "--title", input.title,
    "--name", input.name, "--tag", SCHEDULED_TAG, "--prompt-file", input.promptFile,
    ...(input.model ? ["--model", input.model] : []),
    ...(input.maxCost ? ["--max-cost", input.maxCost] : []),
    ...(input.verify ? ["--verify", input.verify, "--verify-retries", "2"] : []),
  ];
}

/** The launcher script: schedulers have short command limits (schtasks 261 characters), so they run this file. */
export function launcherScript(input: LauncherInput): string {
  const pathLines = input.path ? [`PATH=${quote(input.path)}:"$PATH"`, "export PATH"] : [];
  const shell = input.shell ?? "sh";
  return ["#!/bin/sh", ...pathLines, `exec ${shell === "sh" ? shell : quote(shell)} ${quote(input.runScript)} ${taskArguments(input).map(quote).join(" ")}`, ""].join("\n");
}

/** A Windows PATH (`C:\a;D:\b c`) in the colon form Git's sh reads (`/c/a:/d/b c`). */
export const msysPath = (windowsPath: string): string =>
  windowsPath.split(";").filter((entry) => entry.trim() !== "").map((entry) =>
    entry.replace(/\\/g, "/").replace(/^([A-Za-z]):(?=\/|$)/, (_, drive: string) => `/${drive.toLowerCase()}`).replace(/(.)\/$/, "$1")).join(":");

/**
 * The full path of Git's sh.exe for schtasks, which starts the task with the system PATH: sh.exe on
 * the Windows PATH, else the one beside git.exe (Git\cmd or Git\bin). Plain `sh.exe` when neither is found.
 */
export function windowsShell(windowsPath: string, exists: (file: string) => boolean): string {
  const dirs = windowsPath.split(";").filter((entry) => entry.trim() !== "");
  const candidates = dirs.flatMap((dir) => [
    path.win32.join(dir, "sh.exe"),
    ...(exists(path.win32.join(dir, "git.exe")) ? [path.win32.join(dir, "..", "bin", "sh.exe"), path.win32.join(dir, "..", "usr", "bin", "sh.exe")] : []),
  ]);
  return candidates.find(exists) ?? "sh.exe";
}

const CRON_DAY: Readonly<Record<Day, number>> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

export const cronExpression = ({ hour, minute }: Time, day: Day | null): string =>
  `${minute} ${hour} * * ${day === null ? "*" : CRON_DAY[day]}`;

const WINDOWS_DAY: Readonly<Record<Day, string>> = { sun: "SUN", mon: "MON", tue: "TUE", wed: "WED", thu: "THU", fri: "FRI", sat: "SAT" };

const SYSTEMD_DAY: Readonly<Record<Day, string>> = { sun: "Sun", mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat" };

export interface Installation {
  readonly scheduler: Scheduler;
  /** Files to create, or commands to run, to install the schedule. */
  readonly install: ReadonlyArray<string>;
  readonly uninstall: ReadonlyArray<string>;
}

export interface InstallInput {
  readonly name: string;
  readonly launcher: string;
  readonly workspace: string;
  readonly time: Time;
  readonly day: Day | null;
  readonly title: string;
  readonly prompt: string;
  /** The sh.exe schtasks starts (see windowsShell); `sh.exe` when absent. */
  readonly windowsShell?: string | undefined;
}

const unitName = (name: string): string => `opencode-${name}`;

export function installation(scheduler: Scheduler, input: InstallInput): Installation {
  const { name, launcher, time, day } = input;
  switch (scheduler) {
    case "cron":
      return {
        scheduler,
        install: ["Add this line with `crontab -e`:", `${cronExpression(time, day)} sh ${quote(launcher)}`],
        uninstall: ["Remove that line with `crontab -e`."],
      };
    case "schtasks":
      return {
        scheduler,
        install: [
          `schtasks /Create /TN "${unitName(name)}" /SC ${day === null ? "DAILY" : `WEEKLY /D ${WINDOWS_DAY[day]}`} /ST ${clock(time)} /TR "\\"${input.windowsShell ?? "sh.exe"}\\" \\"${launcher}\\""`,
        ],
        uninstall: [`schtasks /Delete /TN "${unitName(name)}" /F`],
      };
    case "systemd":
      return {
        scheduler,
        install: [
          `Create ~/.config/systemd/user/${unitName(name)}.service:`,
          "[Unit]", `Description=${input.title}`, "[Service]", "Type=oneshot", `ExecStart=/bin/sh ${quote(launcher)}`,
          "",
          `Create ~/.config/systemd/user/${unitName(name)}.timer:`,
          "[Unit]", `Description=${input.title}`, "[Timer]",
          `OnCalendar=${day === null ? "" : `${SYSTEMD_DAY[day]} `}*-*-* ${clock(time)}:00`, "Persistent=true", "[Install]", "WantedBy=timers.target",
          "",
          `Then run: systemctl --user enable --now ${unitName(name)}.timer`,
        ],
        uninstall: [`systemctl --user disable --now ${unitName(name)}.timer`, `Delete the two unit files in ~/.config/systemd/user/.`],
      };
    case "claude":
      return {
        scheduler,
        install: [
          `Claude Code, in a session open on ${input.workspace}: ask it to run this on a schedule with its scheduling tools (/loop, or CronCreate with the cron expression ${cronExpression(time, day)}) and give it this prompt:`,
          `Run \`sh ${quote(launcher)}\`, wait for the job with /opencode:status, and tell me the result.`,
          "A Claude Code schedule lives only in that session (nothing is saved to disk), fires only while the session is idle, and a recurring one expires after 30 days. A cloud routine (/schedule) runs on Anthropic machines that have neither this OpenCode nor this repository folder: use cron, systemd or schtasks for work on this computer.",
        ],
        uninstall: ["Cancel the schedule with CronDelete, or end the /loop."],
      };
  }
}

/** The scheduler to suggest on a platform. */
export const defaultScheduler = (platform: NodeJS.Platform): Scheduler => (platform === "win32" ? "schtasks" : "cron");
