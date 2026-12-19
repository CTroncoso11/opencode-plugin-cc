# Build, test and type checking

The plugin is strict TypeScript with an Effect core
([effect-architecture.md](effect-architecture.md) has the design). Every
companion call and every hook is a fresh process, so the plugin ships bundled: one file per entry point plus shared chunks, no `node_modules`
at runtime.

## Layout

| Path | Contents |
| --- | --- |
| `plugins/opencode/src/` | TypeScript sources (strict, no `any`) and the entry points |
| `plugins/opencode/src/lib/` | Pure and short synchronous modules without Effect, shared by the hooks, the subcommand start and the core, and the extension packs |
| `plugins/opencode/src/core/` | The Effect core: domain types, services, and every subcommand |
| `plugins/opencode/src/mcp/` | The MCP server: the stdio protocol (`json-rpc.ts`) and the tools (`tools.ts`) |
| `plugins/opencode/scripts/run.sh` | The launcher |
| `plugins/opencode/scripts/mcp`, `mcp.cmd` | Start the MCP server; Windows runs the `.cmd`, without `sh` |
| `plugins/opencode/.mcp.json` | Registers the MCP server with Claude Code |
| `plugins/opencode/dist/` | Build output: one `<entry>.mjs` bundle (plus `.map`) per entry point, `chunks/` with code they share or load lazily, `api.d.ts` and `THIRD_PARTY_LICENSES.txt`. Not committed. |
| `scripts/build.ts` | Bundles the entry points with `Bun.build` |
| `scripts/third-party.mjs`, `scripts/licenses/` | Lists the packages in the source maps and writes their licenses; `licenses/` holds the texts of packages that publish none |
| `scripts/bench-startup.mjs` | Cold-start benchmark, optionally against the build of another commit |
| `scripts/mcp-client.mjs` | A small MCP stdio client for the tests and the release dry run |
| `scripts/version.mjs`, `scripts/release-dry-run.mjs`, `scripts/publish-release.sh`, `scripts/zip.mjs` | Release tooling, see [release.md](release.md) |
| `tests/*.test.ts` | Tests of the modules and of the CLI as a process (TypeScript, node:test and bun test); `tests/support.ts` has typed helpers, `tests/v2-fixture.d.mts` types the fake OpenCode server |
| `tests/*.test.mjs` | Tests of the tooling: agents, CI, install and release files |
| `tests/core/` | Unit tests of the Effect core (TypeScript, node:test and bun test) |
| `tests/hardening/<area>/` | Hardening tests per area (for example `safety`: worktrees, path rules, secret scan), run by `npm test`; `npm run coverage` prints line, branch and function coverage of the sources and fails below 90 / 80 / 85 %; `npm run coverage:safety` does the same for the safety sources (97 / 90 / 90 %) |
| `tests/hardening/platform/` | Platform tests: Windows paths with spaces and unicode, Node and Bun, bundle and source, the launcher, concurrent companions, crash and kill recovery. `fixtures/` holds the scripts that run as their own processes. |
| `tsconfig.json` | Type checking of the plugin (Node types only) |
| `scripts/tsconfig.json` | Type checking of the build tooling (Bun types) |
| `eslint.config.mjs` | Lint rules that forbid `any` |

The entry points are `opencode-companion`, `stop-review-gate-hook`,
`session-lifecycle-hook`, `cross-review-hook`, `lib/orphan-launcher` (the
helper that starts detached background workers), `api` (the code mode API),
`script-runner` (`run.sh script <file>`) and `mcp-server` (the MCP server). `scripts/build.ts` bundles
`src/<name>.ts` into `dist/<base name>.mjs`, and writes `dist/api.d.ts` from
`src/api.ts` with `ts.transpileDeclaration`; the build fails when that file has
an `any` or an import (see [v3-contract.md](v3-contract.md#code-mode-api)). The build also sets
`__OPENCODE_CLIENT_VERSION__` to the bundled `@opencode/client` version.

The build splits code (`splitting: true`): what a dynamic `import()` loads goes
into `dist/chunks/` and is read only when that code runs. The companion imports
the Effect core that way, so `--help`, a bad subcommand and the hooks never
load Effect. Never write `import("effect")`: it puts all of Effect (480 KiB)
into the chunk that every subcommand loads. A promise-based module loads a core
module instead, which has named imports and exports a promise function (such as
`saveResultPromise`). `tests/startup-modules.test.ts` lists the modules a cold
`status`, `setup`, `statusline` and Stop hook may load; add one only when the
start needs it, else load it with a dynamic `import()` where it is used. The
check after the build allows imports of Node.js
built-ins and of other chunks (`./...`) only.

## Requirements

| Task | Needs |
| --- | --- |
| Build | Bun 1.4 or later |
| Run the bundles (`dist/`) or the sources | Node 22.6 or later, or Bun 1.4 or later (sources import `.ts` files; `run.sh` checks one minimum for both) |
| Typecheck, lint, tests | Node 22.13 or later (ESLint 10), Bun for the build step |

## Commands

```bash
npm ci
npm run build       # bundle into plugins/opencode/dist/
npm run typecheck   # tsc --noEmit for the plugin and for the build tooling
npm run lint        # ESLint; fails on any `any`. Never run it with --fix.
npm test            # build, then the node:test suite
npm run test:bun    # build, then the same suite under bun test
npm run check       # version check + typecheck + lint + build + test
npm run coverage    # the suite on the sources (not the bundles), with a line and branch report
npm run bench       # build, then the cold-start benchmark
npm run bench -- 40 --baseline main   # also time the build of another commit
npm run release:dry-run -- --out <dir>   # build, check and package a release locally
```

`npm test` and `npm run test:bun` build first (`pretest` scripts), so the tests
never run a stale bundle. `npm test` runs `tests/*.test.mjs`, `tests/*.test.ts`,
`tests/core/*.test.ts` and `tests/hardening/*/*.test.ts`. `npm run test:bun` runs the same files in 4 worker
processes (`--parallel=4`, which isolates each file: the report-section and
job-hook registries of one file do not leak into the next); set `OPENCODE_LIVE_SMOKE_DIR` to a throwaway folder to
add the live smoke test against the local OpenCode service. The tests that start the companion CLI or the Stop hook
as a process run the bundles in `dist/`; the unit tests import the sources.
Set `OPENCODE_COMPANION_FROM_SOURCE=1` to point the process tests at the
sources instead.

## Run from source

`scripts/run.sh` runs `dist/<entry>.mjs`. When `dist/` is missing (a checkout
that was not built), it runs the source file `src/<entry>.ts` instead, with
`--experimental-strip-types` under Node so it loads on Node 22.6 to 22.17
(later versions strip types by default). Bun runs TypeScript natively.
`hooks/hooks.json` passes `<entry>.mjs` to `run.sh`, which picks the bundle or
the source.

```bash
sh plugins/opencode/scripts/run.sh setup --json                               # dist, else source
OPENCODE_COMPANION_FROM_SOURCE=1 sh plugins/opencode/scripts/run.sh status    # always source
```

A checkout that has a `dist/` from an earlier build keeps running that build
until you rebuild or delete `dist/`. Background task workers, and the orphan
launcher that starts them, run the entry point the companion runs:
`entryScript()` in `src/lib/plugin-paths.ts` picks `dist/<entry>.mjs` when the
companion is bundled, else `src/<entry>.ts` with the strip-types flags.
Code that needs a plugin folder (`prompts/`) finds it with `pluginRoot()`, which
works from `dist/`, `dist/chunks/` and `src/` alike.

## Is `dist/` committed?

No. `plugins/opencode/dist/` is in `.gitignore` on `main`.

- Minified bundles produce unreadable diffs and merge conflicts on every change.
- A committed bundle can drift from its sources; a CI build cannot.
- The main checkout keeps working without a build, because `run.sh` falls back
  to the sources (with `npm ci` for `@opencode/client`).

Releases carry the bundles. CI builds them from a tagged source commit and
publishes the built tree on the `release` branch, tagged `opencode--v<version>`,
with a zip and `SHA256SUMS` on the GitHub Release. See [release.md](release.md).

## Type checking

`tsconfig.json` covers `plugins/opencode/src` and `tests/**/*.ts`. It is
strict: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
`noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`,
`verbatimModuleSyntax`, `isolatedModules` and `erasableSyntaxOnly`. `allowJs`
lets the tests import the JavaScript test helpers (`tests/helpers.mjs`, typed
by JSDoc, and `tests/v2-fixture.mjs`, typed by `tests/v2-fixture.d.mts`).

`scripts/tsconfig.json` checks the build tooling with `checkJs` on.

## Lint

`npm run lint` runs ESLint with `--max-warnings 0` and these rules:

- `@typescript-eslint/no-explicit-any` and `@typescript-eslint/ban-ts-comment`
  on every `.ts` file.
- `@typescript-eslint/no-unsafe-argument`, `-assignment`, `-call`,
  `-member-access` and `-return` on every `.ts` file (type-aware, through the
  TypeScript project service): an implicit `any`, from `JSON.parse` or from a
  JavaScript helper without JSDoc types, cannot flow into TypeScript code.
- `local/no-jsdoc-any` (defined in `eslint.config.mjs`) on every `.ts`, `.mjs`
  and `.js` file: a JSDoc type that contains `any`, or is only `*`, fails.

Fix lint errors by hand. Do not run ESLint with `--fix`.

## Start-up benchmark

`node scripts/bench-startup.mjs [runs]` (or `npm run bench`, which builds first)
times a cold `status --json`, `setup --json` and Stop hook (review gate off),
from source and from the bundle, under Node and Bun, alternating the variants so
all of them see the same machine load. Numbers are wall-clock milliseconds per
process. `--baseline <ref>` adds the bundle of another commit as a third variant
(the ref needs the top-level `scripts/` folder, so `feat/v3` itself cannot be a
baseline).

### Baseline: feat/v3-ts

The reference for the migration. Every later change must keep the `dist`
median of each command within 20 ms of these numbers (`npm run bench -- 15
--baseline c796e60`, the commit this table was measured on). Windows 11, 15 runs each, measured on the commit that
merged v3 with the TypeScript base (Effect `setup` and `status`, `src/lib`
modules, all other subcommands JavaScript):

| Runtime | Command | Source median | Dist median | Source min | Dist min |
| --- | --- | ---: | ---: | ---: | ---: |
| Node 24.24.0 | status | 540 | 141 | 534 | 137 |
| Node 24.24.0 | setup | 704 | 296 | 693 | 289 |
| Node 24.24.0 | Stop hook | 544 | 131 | 528 | 127 |
| Bun 1.4.3 | status | 258 | 118 | 253 | 115 |
| Bun 1.4.3 | setup | 402 | 263 | 399 | 258 |
| Bun 1.4.3 | Stop hook | 185 | 108 | 182 | 106 |

With every subcommand on Effect and the extension packs, the
same benchmark against a build of `c796e60` on the same machine, 15 runs each,
Node 24.24.0 and Bun 1.4.5:

| Runtime | Command | Dist median | Baseline median | Δ median | Dist min | Baseline min |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Node 24.24.0 | status | 156 | 149 | +7 | 151 | 145 |
| Node 24.24.0 | setup | 309 | 309 | 0 | 304 | 301 |
| Node 24.24.0 | Stop hook | 114 | 132 | -18 | 112 | 129 |
| Bun 1.4.5 | status | 131 | 128 | +3 | 128 | 124 |
| Bun 1.4.5 | setup | 280 | 277 | +3 | 276 | 272 |
| Bun 1.4.5 | Stop hook | 102 | 113 | -11 | 99 | 110 |

The hooks run on Effect. With the review gate off the Stop hook loads only a small part of it; it loads the review
chunk only when a stop needs a review.

`setup` includes `opencode --version` and a probe of the local service, so it
moves with the machine; compare it against a baseline run on the same machine,
not against this table. "Source" runs the unbundled files with
`--experimental-strip-types`; it loads every imported module, `effect` and
`@opencode/client` included, which is why it is several times slower than
`dist`. Users run `dist`.

The Effect code is in the lazily loaded chunks of `setup` and `status` only.
Loading unbundled `effect` costs about 400 ms per process, a tree-shaken bundle
about 6 ms. The companion uses the promise client of `@opencode/client`, which
does not load Effect. The cost of the Effect chunk against the JavaScript
version is in [effect-architecture.md](effect-architecture.md#benchmark).

## MCP server

`dist/mcp-server.mjs` serves the code mode API as MCP tools over stdio
([v3-contract.md](v3-contract.md#mcp-server) has the contract). It speaks
the protocol with a small hand-written JSON-RPC loop (`src/mcp/json-rpc.ts`,
about 150 lines) instead of the official `@modelcontextprotocol/sdk`.

Measured on Windows 11 (Node 24.24.0, Bun 1.4.5), 15 cold starts each:
spawn, `initialize` and `tools/list` until both answers are read. The two
prototypes serve the same eight tool names with small schemas; the SDK one uses
`McpServer` with zod schemas and `StdioServerTransport` (SDK 1.32.3, zod 4),
bundled and minified like the plugin.

| Server | Bundle | Node median | Bun median |
| --- | ---: | ---: | ---: |
| SDK prototype (no Effect) | 369.3 KiB | 77 ms | 71 ms |
| Hand-written prototype | 0.8 KiB | 43 ms | 35 ms |
| `dist/mcp-server.mjs` (Effect Schema decoding, eight real tools) | 3.3 KiB entry + 8.5 KiB tools chunk + shared Effect chunks | 62 ms | 51 ms |

Why hand-written:

- The server needs a small part of the protocol: `initialize`, `ping`,
  `tools/list`, `tools/call`, cancellation and progress. The SDK adds about
  370 KiB (zod, ajv and the transports), and 30 to 35 ms to every start.
- The SDK would add a second schema library next to Effect Schema, which
  already decodes the arguments and writes the JSON Schemas
  (`Schema.toJsonSchemaDocument`), and eight more bundled packages (the SDK,
  zod, zod-to-json-schema, ajv, ajv-formats and three ajv dependencies), each
  with a license to ship in `THIRD_PARTY_LICENSES.txt`.
- The protocol code is covered by `tests/mcp-json-rpc.test.ts` and by the
  process tests that run the built server.

The server is one long-lived process per Claude Code session, so its start
does not count toward the per-call budget of the companion; the `npm run bench`
numbers (status, setup, Stop hook) do not change.

## Code guide

[migration-guide.md](migration-guide.md) has the layout, the domain types and
services, the checklist for a change and the test rules.

### Rules

- Strict TypeScript with the settings above. Never `any`, explicit or as a
  cast: use interfaces, type aliases, generics, `unknown` with narrowing, or
  Effect Schema at trust boundaries (files, hook input, environment, HTTP).
- Erasable syntax only (`erasableSyntaxOnly`): no `enum`, `namespace` or
  parameter properties, so Node can strip the types of a source run.
- Relative imports name the real file, `.ts` included.
- Use `effect` 4.1.0, the version `@opencode/client` already depends on, so the
  bundle carries one copy (it is in `plugins/opencode/package.json`). Use named
  imports (`import { Schema } from "effect"`) so the bundler drops what is
  unused, and check `npm run bench -- --baseline <previous ref>` after the
  change.
- No duplicated helpers: shared code goes into one module in `src/`.
- `npm run check` passes on every commit.
