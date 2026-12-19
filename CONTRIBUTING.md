# Contributing

Pull requests are welcome. For a large change, open a draft pull request first
and describe the idea.

## Set up

You need Node.js 22.6 or later, Bun 1.4 or later, Git and a POSIX `sh`.

```bash
git clone https://github.com/CTroncoso11/opencode-plugin-cc.git
cd opencode-plugin-cc
npm ci
npm run build
claude plugin marketplace add "$(pwd)/plugins"
claude plugin install opencode@ctroncoso-opencode-plugin-cc
```

The plugin then runs from your clone. After a change, build again and run
`/reload-plugins`.

## Before you open a pull request

```bash
npm run check      # versions, types, lint, build and the Node tests
npm run test:bun   # the same tests under Bun
```

- Use [Conventional Commits](https://www.conventionalcommits.org/): release-please
  makes the version and the changelog from them.
- Add a test for each behavior you change. Tests use a fake OpenCode server and
  need no provider.
- Code that waits, retries, locks, starts a process or can be cancelled uses
  Effect. See [docs/effect-architecture.md](docs/effect-architecture.md).
- Do not use `any`. Do not commit `plugins/opencode/dist/`.
- Keep the notices of the original projects in [NOTICE](NOTICE).

More: [docs/build.md](docs/build.md), [docs/testing.md](docs/testing.md) and
[docs/release.md](docs/release.md).
