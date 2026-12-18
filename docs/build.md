# Build, test and TypeScript migration

The plugin is moving from plain JavaScript to strict TypeScript and Effect, one
module at a time ([effect-architecture.md](effect-architecture.md) has the
design). Every companion call and every hook is a fresh process, so the plugin
ships bundled: one file per entry point plus shared chunks, no `node_modules`
at runtime.

## Layout

| Path | Contents |
| --- | --- |
| `plugins/opencode/src/` | TypeScript sources (strict, no `any`) |
| `plugins/opencode/src/lib/` | Migrated modules in plain TypeScript (no Effect at run time), shared by the JavaScript and the Effect core |
| `plugins/opencode/src/core/` | The Effect core: domain types, services, and the subcommands ported to it (`setup`, `status`) |
| `plugins/opencode/scripts/` | JavaScript sources not migrated yet, re-export shims of migrated modules, and the launcher `run.sh` |
| `plugins/opencode/dist/` | Build output: one `<entry>.mjs` bundle (plus `.map`) per entry point, `chunks/` with code they share or load lazily, and `THIRD_PARTY_LICENSES.txt`. Not committed. |
| `scripts/build.ts` | Bundles the entry points with `Bun.build` |
| `scripts/third-party.mjs`, `scripts/licenses/` | Lists the packages in the source maps and writes their licenses; `licenses/` holds the texts of packages that publish none |
| `scripts/bench-startup.mjs` | Cold-start benchmark, optionally against the build of another commit |
| `scripts/version.mjs`, `scripts/release-dry-run.mjs`, `scripts/publish-release.sh`, `scripts/zip.mjs` | Release tooling, see [release.md](release.md) |
| `tests/*.test.ts` | Tests of the migrated modules (TypeScript, node:test and bun test); `tests/support.ts` has typed helpers, `tests/v2-fixture.d.mts` types the fake OpenCode server |
| `tests/core/` | Unit tests of the Effect core (TypeScript, node:test and bun test) |
| `tsconfig.json` | Type checking of the plugin (Node types only) |
| `scripts/tsconfig.json` | Type checking of the build tooling (Bun types) |
| `eslint.config.mjs` | Lint rules that forbid `any` |

The entry points are `opencode-companion`, `stop-review-gate-hook`,
`session-lifecycle-hook`, `cross-review-hook` and `lib/orphan-launcher` (the
helper that starts detached background workers). `scripts/build.ts` takes
`src/<name>.ts` when it exists, else `scripts/<name>.mjs`, so an entry point
moves to TypeScript without a change to the build. The build also sets
`__OPENCODE_CLIENT_VERSION__` to the bundled `@opencode/client` version.

The build splits code (`splitting: true`): what a dynamic `import()` loads goes
into `dist/chunks/` and is read only when that code runs. The companion imports
the Effect core that way, so the subcommands that are still JavaScript, and the
hooks, never load Effect. The check after the build allows imports of Node.js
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
npm run bench       # build, then the cold-start benchmark
npm run bench -- 40 --baseline main   # also time the build of another commit
npm run release:dry-run -- --out <dir>   # build, check and package a release locally
```

`npm test` and `npm run test:bun` build first (`pretest` scripts), so the tests
never run a stale bundle. `npm test` runs `tests/*.test.mjs`, `tests/*.test.ts`
and `tests/core/*.test.ts`. `npm run test:bun` runs the same files in 4 worker
processes (`--parallel=4`, which isolates each file: the report-section and
job-hook registries of one file do not leak into the next); set `OPENCODE_LIVE_SMOKE_DIR` to a throwaway folder to
add the live smoke test against the local OpenCode service. The tests that start the companion CLI or the Stop hook
as a process run the bundles in `dist/`; the unit tests import the sources.
Set `OPENCODE_COMPANION_FROM_SOURCE=1` to point the process tests at the
sources instead.

## Run from source

`scripts/run.sh` runs `dist/<entry>.mjs`. When `dist/` is missing (a checkout
that was not built), it runs the source file `scripts/<entry>.mjs` instead, with
`--experimental-strip-types` under Node so the `.ts` imports load on Node 22.6 to
22.17 (later versions strip types by default). Bun runs TypeScript natively.

```bash
sh plugins/opencode/scripts/run.sh setup --json                               # dist, else source
OPENCODE_COMPANION_FROM_SOURCE=1 sh plugins/opencode/scripts/run.sh status    # always source
```

A checkout that has a `dist/` from an earlier build keeps running that build
until you rebuild or delete `dist/`. Background task workers, and the orphan
launcher that starts them, run the entry point the companion runs:
`entryScript()` in `src/lib/plugin-paths.ts` picks `dist/<entry>.mjs` when the
companion is bundled, else `scripts/<entry>.mjs` with the strip-types flags.
Code that needs a plugin folder (`prompts/`) finds it with `pluginRoot()`, which
works from `dist/`, `dist/chunks/` and `scripts/` alike.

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

`tsconfig.json` covers `plugins/opencode/src`, `plugins/opencode/scripts` and
`tests/**/*.ts`. It is strict: `strict`, `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`,
`noFallthroughCasesInSwitch`, `verbatimModuleSyntax`, `isolatedModules` and
`erasableSyntaxOnly`. `allowJs` lets TypeScript modules import the JavaScript
that is not migrated yet, and the bundler takes mixed JavaScript and TypeScript.

`checkJs` is off for the project. With it on, the JavaScript that is not migrated
has about 400 errors under these strict settings, mostly untyped JSON state and
SDK results. Clean files opt in with `// @ts-check` on their first line:

| Checked (`// @ts-check`) | Not checked yet |
| --- | --- |
| `scripts/lib/git.mjs` | the entry points in `scripts/*.mjs` |
| the re-export shims of migrated modules: `args`, `attachments`, `cli`, `config`, `errors`, `file-lock`, `fs`, `hook-input`, `job-filters`, `notify`, `opencode-server`, `parallel`, `process`, `queue`, `recipes`, `render`, `rules-sync`, `state`, `workspace`, the `ux` packs, and the commands `best-of`, `fanout`, `queue`, `followup`, `statusline`, `sync-rules` | every other `scripts/lib/*.mjs`, `scripts/commands/*.mjs` and pack module |

`scripts/tsconfig.json` checks the build tooling with `checkJs` on.

## Lint

`npm run lint` runs ESLint with `--max-warnings 0` and these rules:

- `@typescript-eslint/no-explicit-any` and `@typescript-eslint/ban-ts-comment`
  on every `.ts` file.
- `@typescript-eslint/no-unsafe-argument`, `-assignment`, `-call`,
  `-member-access` and `-return` on every `.ts` file (type-aware, through the
  TypeScript project service): an implicit `any`, from `JSON.parse` or from a
  JavaScript module without JSDoc types, cannot flow into TypeScript code.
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

The reference for the migration groups. Every later change must keep the `dist`
median of each command within 20 ms of these numbers (`npm run bench -- 15
--baseline feat/v3-ts`). Windows 11, 15 runs each, measured on the commit that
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

## Migration plan

[migration-guide.md](migration-guide.md) has the per-module checklist, the
shim rule, the test conversion rule, and what each group gets from the domain
types and services. [effect-architecture.md](effect-architecture.md#migration-order)
has the order.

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
