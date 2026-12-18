// Runs in its own process: loads state.ts from the folder in argv[2] and prints its data root.

import path from "node:path";
import { pathToFileURL } from "node:url";

interface StateModule {
  readonly dataRoot: () => string;
}

const loaded: unknown = await import(pathToFileURL(path.join(process.argv[2] ?? "", "state.ts")).href);
const isStateModule = (value: unknown): value is StateModule => typeof value === "object" && value !== null && "dataRoot" in value;
if (!isStateModule(loaded)) throw new Error("state.ts has no dataRoot");
process.stdout.write(`${loaded.dataRoot()}\n`);
