# Releases

Every release ships the **compiled** plugin: the bundles in
`plugins/opencode/dist/`, the launcher, and the Markdown and JSON files that
Claude Code loads. Users need Node.js 22 or Bun 1.4 to run it. They do not need
npm, TypeScript, Bun as a build tool, or `node_modules`.

## Design

| Piece | Where | Made by |
| --- | --- | --- |
| Source, `CHANGELOG.md`, version | `main` | Pull requests, then the release PR |
| Release PR (version bump and changelog) | Pull request into `main` | release-please |
| Source tag `source-v<version>` and GitHub Release | Merge commit of the release PR on `main` | release-please |
| Built marketplace, one commit per release | Branch `release` | `publish` job in `release.yml` |
| Plugin tag `opencode--v<version>` | That commit on `release` | `publish` job |
| `opencode-plugin-cc-v<version>.zip` and `SHA256SUMS` | Assets of the GitHub Release | `publish` job |

`.claude-plugin/marketplace.json` on `main` is what users and catalogs read. Its
plugin has a `git-subdir` source: the folder `plugins/opencode` of the branch
`release`. `scripts/marketplace.mjs` makes the two other copies from it, which
differ only in the plugin's `source`:

| Copy | Plugin source | For |
| --- | --- | --- |
| `main`: `.claude-plugin/marketplace.json` | `git-subdir`, branch `release` | `/plugin marketplace add CTroncoso11/opencode-plugin-cc` |
| `release` and the zip: the same path | `./plugins/opencode` | `#release`, `#opencode--v<version>`, offline installs |
| A clone, after a build: `plugins/.claude-plugin/marketplace.json` (ignored by git) | `./opencode` | Development: the plugin runs in place |

The `release` branch holds only the built tree:

```text
.claude-plugin/marketplace.json      source "./plugins/opencode"
.gitattributes                       "* -text": files check out byte for byte
CHANGELOG.md  LICENSE  NOTICE  README.md
plugins/opencode/.claude-plugin/plugin.json
plugins/opencode/.mcp.json           the MCP server, started through scripts/mcp
plugins/opencode/{agents,commands,hooks,prompts,skills}/
plugins/opencode/scripts/run.sh      the launcher; it runs dist/<entry>.mjs
plugins/opencode/scripts/mcp(.cmd)   start the MCP server (.cmd on Windows)
plugins/opencode/dist/*.mjs(.map)    one bundle per entry point
plugins/opencode/dist/THIRD_PARTY_LICENSES.txt   licenses of the bundled packages
```

Why this design:

- **Claude Code installs from git.** A user adds a marketplace as `owner/repo`
  or `owner/repo#<ref>`. A plugin with a `git-subdir` source is read from the
  branch it names, one with a relative `source` from the marketplace's own checkout ([Host and maintain a marketplace](https://code.claude.com/docs/en/plugins/host-marketplace.md),
  [Marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md)).
  A branch that holds the built tree is therefore an installable marketplace
  with no build step on the user's machine. No ref and `#release` follow new releases;
  `#opencode--v<version>` stays on one.
- **Built files stay out of `main`.** Minified bundles in `main` would conflict
  on every change and could drift from their sources. The `release` branch is
  written only by CI, from a tagged source commit.
- **`opencode--v<version>` is Claude Code's own tag format** for plugin
  releases. Version constraints of plugins that depend on `opencode` resolve
  against these tags in the marketplace repository, so they must point at the
  built tree ([Plugin dependencies](https://code.claude.com/docs/en/plugins/dependencies.md)).
- **Updates follow `version`.** Claude Code gives users a new copy only when the
  plugin's `version` changes. release-please bumps it in every file at once.
- **Source tags carry a `source-` prefix** so that no tag named like a plugin
  release points at a tree without `dist/`.
- **The zip is the same tree.** Unzipped, it is a local marketplace for offline
  installs. `SHA256SUMS` lets users check the download.

### Why release-please, not Changesets

- The repository already uses Conventional Commits. release-please turns them
  into the version bump and the changelog; contributors add no extra files.
- The single source of truth is the root `package.json`, which is the npm
  workspace root. Changesets versions only workspace packages, never the root,
  so it cannot bump it.
- release-please updates the other version fields through `extra-files` in
  `release-please-config.json`. `scripts/version.mjs` reads the same list, so the
  release PR and the local sync can never disagree.

## Version fields

The root `package.json` holds the version. These copies follow it:

| File | Field |
| --- | --- |
| `package-lock.json` | `version`, `packages[""].version`, `packages["plugins/opencode"].version` |
| `plugins/opencode/package.json` | `version` |
| `plugins/opencode/.claude-plugin/plugin.json` | `version` (the one Claude Code uses) |
| `.claude-plugin/marketplace.json` | `version` (of the marketplace) |
| `.release-please-manifest.json` | `"."` |

The plugin entry in `marketplace.json` has no `version`. Claude Code uses the
`plugin.json` value when both are set, and its docs say to set it in one place.
The dry run fails when the entry has one.

```bash
npm run version:check   # fails when a copy differs (part of npm run check and CI)
npm run version:sync    # writes package.json's version into every copy
```

## Cut a release

1. Merge pull requests into `main` with Conventional Commit messages. `fix:` and
   `perf:` make a patch release, `feat:` a minor release, and `feat!:` or a
   `BREAKING CHANGE:` footer a major release. Types that the changelog hides,
   such as `docs:`, `chore:`, `ci:`, `test:` and `refactor:`, do not start a
   release on their own.
2. On each push to `main`, release-please opens or updates the release PR
   `chore(main): release source <version>`. Review its `CHANGELOG.md` entry;
   edit the PR if needed.
3. Merge the release PR. `release.yml` then:
   1. tags the merge commit `source-v<version>` and creates the GitHub Release
      as a **draft** (`"draft": true` with `"force-tag-creation": true` in
      `release-please-config.json`), so nobody sees a release whose checks
      have not passed;
   2. checks out that tag, checks that `package.json` has the released version,
      and runs `npm run check` and `npm run test:bun`;
   3. runs `scripts/release-dry-run.mjs`, which builds the tree, validates it,
      zips it, extracts the zip, and runs the companion, both hooks and the
      MCP server from the extracted copy under Node and Bun;
   4. tests the zip with `unzip -t` and `sha256sum -c`;
   5. runs `scripts/publish-release.sh`, which commits the tree onto `release`
      and pushes it with the tag `opencode--v<version>`;
   6. installs the plugin with Claude Code from the marketplace on `main`, and
      checks its version and that it runs. If this fails, the release stays a
      draft, but the branch `release` has moved: publish a fix at once;
   7. attaches the zip and `SHA256SUMS` to the GitHub Release, and only then
      makes it public and marks it as the latest release.
4. Check the release: `/plugin marketplace add CTroncoso11/opencode-plugin-cc#opencode--v<version>`
   in a scratch Claude Code profile, or unzip the asset and run
   `claude plugin validate <folder>`.

To force a version, add `Release-As: 2.4.0` to the body of a commit on `main`.

If the `publish` job fails, the release stays a draft. Fix the cause and use
**Re-run failed jobs**: the job reuses the outputs of the release-please job,
and every step can run again. `publish-release.sh` does nothing when the
`opencode--v<version>` tag already exists, and the upload replaces existing
assets.

To run release-please without a new push (for example after you change a
repository setting), start **Release** by hand from the Actions tab
(`workflow_dispatch`).

## Pipeline guards

- Every job in `ci.yml` and `release.yml` has `timeout-minutes`, so a test that
  hangs stops the run within minutes instead of after GitHub's 6-hour limit.
- `ci.yml` runs the `check` job on Linux and Windows, and also on macOS in the
  weekly and manual runs (GitHub often has no free macOS runner). When tests fail,
  `scripts/test-annotations.mjs` turns the Node.js test log and the Bun JUnit
  report into error annotations that name each failed test, its file and line.
- `.github/dependabot.yml` opens weekly pull requests for the pinned actions and
  the npm dependencies. TypeScript stays on its current minor version until
  typescript-eslint supports the next one.

## Rehearse a release locally

```bash
npm ci
npm run release:dry-run                       # writes to <tmp>/opencode-plugin-cc-release
npm run release:dry-run -- --out ../scratch/release/out
```

`--out` must be outside the repository, with no `node_modules` folder above it,
and either new, empty, or the output of an earlier dry run (which holds the
marker file `.opencode-release-dry-run`). The dry run deletes and rewrites it.

The dry run runs the same script CI runs and writes what CI would publish:

| Path in `--out` | Contents |
| --- | --- |
| `tree/` | the commit that would go onto `release` |
| `opencode-plugin-cc-v<version>.zip`, `SHA256SUMS` | the GitHub Release assets |
| `unzipped/` | the extracted zip, where the smoke tests run |
| `remote.git/`, `clone/` | a local bare repository that `publish-release.sh` pushed to twice, and a clone of its tag |

It also checks that the version fields agree, that `plugin.json` and
`marketplace.json` are valid and agree, that every `${CLAUDE_PLUGIN_ROOT}/...`
path and every `run.sh <entry>` in commands, skills, agents and hooks exists in
the tree, that hooks start through `run.sh`, that each MCP server in
`.mcp.json` (or in `mcpServers` of `plugin.json`) starts as
`${CLAUDE_PLUGIN_ROOT}/scripts/mcp` with its entry in `dist/`
(the smoke test then calls `initialize`, `tools/list` and the status tool),
that `scripts/` holds nothing
else and that `src/` is not shipped (so `run.sh` can only run `dist/`), that `dist/THIRD_PARTY_LICENSES.txt`
covers every package in the source maps (chunks included), that the bundles
and chunks import only Node.js built-ins and other files in `dist/`, and that no `node_modules` folder is in the tree or above it. When
`claude` is on `PATH`, it runs `claude plugin validate` on the marketplace and
the plugin.

Options: `--node <path>` (repeatable) smoke-tests with other Node.js binaries,
`--skip-build` uses the current `dist/`. The tree takes tracked files from the
git index, so line endings match a CI checkout; the dry run warns when the
working tree has uncommitted changes.

## Repository settings

- **Settings, Actions, General, Workflow permissions:** choose **Read and write
  permissions** and turn on **Allow GitHub Actions to create and approve pull
  requests**, so release-please can open the release PR.
- **Optional secret `RELEASE_PLEASE_TOKEN`:** pull requests opened with the
  default `GITHUB_TOKEN` do not start `ci.yml`; with this token they do.
  Without it, push an empty commit to the release PR branch to run CI. To add
  it:
  1. GitHub, **Settings** (your account), **Developer settings**, **Personal
     access tokens**, **Fine-grained tokens**, **Generate new token**.
  2. **Repository access:** only this repository. **Permissions:** Contents,
     Issues and Pull requests set to **Read and write** (Metadata read-only is
     added for you). Pick an expiration date and note it.
  3. Repository **Settings**, **Secrets and variables**, **Actions**, **New
     repository secret**, name `RELEASE_PLEASE_TOKEN`, paste the token.
- **Branch `release`:** do not commit to it by hand. If you protect it, allow
  GitHub Actions to push to it.

## First release with this pipeline

`release-please-config.json` sets `bootstrap-sha` to the `chore(release): 2.2.0`
commit, so the first release PR lists only the commits after 2.2.0. Once the
first `source-v<version>` tag exists, release-please ignores `bootstrap-sha`.
