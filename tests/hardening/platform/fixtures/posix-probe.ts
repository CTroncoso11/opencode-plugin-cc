// Runs in its own process: pretends to be a POSIX system (argv[2] is the platform name), loads process.ts
// and prints what its platform-specific functions do.

import path from "node:path";
import { pathToFileURL } from "node:url";

type SpawnDetached = (cmd: string, args: string[]) => { readonly pid?: number };

interface ProcessModule {
  readonly killProcessTree: (pid: number, signal?: NodeJS.Signals) => void;
  readonly mergeEnv: (extra: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  readonly processCommandLine: (pid: number) => string | null;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly opencodeServiceCommand: () => string[] | undefined;
  readonly buildSpawnCommand: (cmd: string, args: string[]) => { readonly command: string; readonly args: string[] };
  readonly spawnDetached: SpawnDetached;
}

const isProcessModule = (value: unknown): value is ProcessModule =>
  typeof value === "object" && value !== null && "killProcessTree" in value && "spawnDetached" in value && "mergeEnv" in value;

Object.defineProperty(process, "platform", { value: process.argv[2] });
const loaded: unknown = await import(pathToFileURL(path.join(process.argv[3] ?? "", "process.ts")).href);
if (!isProcessModule(loaded)) throw new Error("process.ts has no exports");

const child = loaded.spawnDetached(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
const pid = child.pid ?? 0;
await new Promise((resolve) => setTimeout(resolve, 300));
const aliveBefore = loaded.isProcessAlive(pid);
loaded.killProcessTree(pid, "SIGKILL");
loaded.killProcessTree(2 ** 22 + 77_777, "SIGKILL");

for (let i = 0; i < 100 && loaded.isProcessAlive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
const merged = loaded.mergeEnv({ opencode_probe_case: "lower" });

process.stdout.write(`${JSON.stringify({
  aliveBefore,
  aliveAfter: loaded.isProcessAlive(pid),
  hasLower: merged["opencode_probe_case"] === "lower",
  cmdlineInvalid: loaded.processCommandLine(-5),
  cmdlineOwn: typeof loaded.processCommandLine(process.pid),
  spec: loaded.buildSpawnCommand("anything", ["a b"]),
})}\n`);
