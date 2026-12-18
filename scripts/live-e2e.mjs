// Runs the opt-in live E2E suite against the real local OpenCode server.
// Every test gets its own scratch folder under OPENCODE_LIVE_SCRATCH (default: the temp folder).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve("tests/hardening/live-e2e");
const files = fs.readdirSync(dir).filter((name) => name.endsWith(".test.ts")).map((name) => path.join(dir, name));
const result = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--test", ...process.argv.slice(2), ...files],
  { stdio: "inherit", env: { ...process.env, OPENCODE_LIVE: "1" } },
);
process.exit(result.status ?? 1);
