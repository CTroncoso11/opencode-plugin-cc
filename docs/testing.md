# Testing

## Suites

| Suite | Command | Notes |
| --- | --- | --- |
| Unit and process tests | `npm test` | Builds first, then runs `node --test` over `tests/*.test.mjs`, `tests/*.test.ts`, `tests/core/` and `tests/hardening/*/`. Live tests skip without `OPENCODE_LIVE=1`. |
| Coverage | `npm run coverage` | Runs the same suite on the TypeScript sources (`OPENCODE_COMPANION_FROM_SOURCE=1`, so child processes count) and fails below 90 % lines, 80 % branches and 85 % functions. `npm run coverage:safety` checks the safety modules at 97 / 90 / 90 %. |
| Bun | `npm run test:bun` | Builds, then `bun test --timeout 60000 --parallel=4 tests/`. |
| Live | `OPENCODE_LIVE=1 npm run test:live` | Real OpenCode server, `sh run.sh` per test, throwaway git repos. Set `OPENCODE_LIVE_SCRATCH` for the repo folder, `OPENCODE_LIVE_MODEL` / `OPENCODE_LIVE_ALT_MODEL` for models (default `deepseek/deepseek-flash`, `deepseek/deepseek-v4-pro`). `npm run coverage:live` measures the sources through the live tests. |

`npm run check` runs version check, typecheck, lint and `npm test`.

## Coverage

Measured with `npm run coverage` on the merged hardening branches:

| Lines | Branches | Functions |
| --- | --- | --- |
| 99.85 % | 97.42 % | 98.62 % |

## Live suite

Last run: 46 tests, 45 pass on the first run. The failure was `cancels a running task and keeps its changes undoable`, a timing race with the real model (the task can finish before the cancel). It passed when run again alone.
