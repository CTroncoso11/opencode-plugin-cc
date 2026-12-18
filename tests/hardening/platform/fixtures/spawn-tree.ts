// Runs in its own process: starts an idle child, prints "<own pid> <child pid>" and stays alive.

import { spawn } from "node:child_process";
import path from "node:path";

const flags = process.versions.bun === undefined ? ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"] : [];
const child = spawn(process.execPath, [...flags, path.join(import.meta.dirname, "idle.ts")], { stdio: "ignore" });
process.stdout.write(`${process.pid} ${child.pid}\n`);
setInterval(() => undefined, 1_000);
