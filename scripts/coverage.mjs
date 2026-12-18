// Test coverage of the TypeScript sources: the process tests run the sources
// (not the bundles), so the companion's child processes count too.

import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, [
  "--experimental-strip-types",
  "--disable-warning=ExperimentalWarning",
  "--experimental-test-coverage",
  "--test-coverage-include=plugins/opencode/src/**",
  "--test-coverage-exclude=tests/**",
  "--test-coverage-lines=90",
  "--test-coverage-branches=80",
  "--test-coverage-functions=85",
  ...process.argv.slice(2),
  "--test",
  "tests/*.test.mjs", "tests/*.test.ts", "tests/core/*.test.ts", "tests/hardening/*/*.test.ts",
], { stdio: "inherit", env: { ...process.env, OPENCODE_COMPANION_FROM_SOURCE: "1" }, shell: false });

process.exit(result.status ?? 1);
