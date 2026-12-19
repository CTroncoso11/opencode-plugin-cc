#!/bin/sh
# Start the OpenCode companion with Bun (>= 1.4) when it is on PATH, else Node (>= 22.6).
#
#   sh run.sh <subcommand> [args...]     runs opencode-companion.mjs
#   sh run.sh <entry>.mjs [args...]      runs another entry point (hooks, mcp-server.mjs)
#   sh run.sh script <file> [args...]    runs a code mode script (.mjs, .mts or .ts);
#                                        it imports the API from process.env.OPENCODE_API
#
# Entry points run from the bundled ../dist/<entry>.mjs. When dist/ is missing
# (a source checkout that was not built), or OPENCODE_COMPANION_FROM_SOURCE=1,
# the TypeScript source ../src/<entry>.ts runs instead. Without dist/ and
# without node_modules (a copy of main installed as a plugin), it explains how
# to switch to the compiled release.
# OPENCODE_COMPANION_RUNTIME=node|bun forces one runtime.

dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
root=${dir%/*}
case "${1:-}" in
  script) name=script-runner.mjs; shift ;;
  *.mjs) name=$1; shift ;;
  *) name=opencode-companion.mjs ;;
esac

# has_client <dir>: @opencode/client is in a node_modules at or above <dir>
# (an absolute path). No subshells: a failed fork must not end the walk early.
has_client() {
  d=$1
  while [ -n "$d" ]; do
    [ -d "$d/node_modules/@opencode/client" ] && return 0
    d=${d%/*}
  done
  [ -d "/node_modules/@opencode/client" ]
}

script=$root/dist/$name
source=$root/src/${name%.mjs}.ts
if [ "${OPENCODE_COMPANION_FROM_SOURCE:-}" = 1 ] || [ ! -f "$script" ]; then
  script=$source
fi
if [ ! -d "$root/dist" ] && [ "${OPENCODE_COMPANION_FROM_SOURCE:-}" != 1 ] && ! has_client "$root"; then
  cat >&2 <<'EOF'
opencode-companion: this copy of the plugin has no compiled files (dist/) and no
node_modules, so it cannot run. Releases after 2.2.0 are compiled and install from
the release branch. Switch once:
  claude plugin uninstall opencode@ctroncoso-opencode-plugin-cc --keep-data
  claude plugin marketplace remove ctroncoso-opencode-plugin-cc
  claude plugin marketplace add CTroncoso11/opencode-plugin-cc#release
  claude plugin install opencode@ctroncoso-opencode-plugin-cc
In a source checkout, run "npm ci && npm run build" at the repository root.
EOF
  exit 1
fi

# version_at_least <version> <major> <minor>
version_at_least() {
  v=${1#v}
  major=${v%%.*}
  rest=${v#*.}
  minor=${rest%%.*}
  case "$major.$minor" in
    *[!0-9.]* | .* | *.) return 1 ;;
  esac
  [ "$major" -gt "$2" ] || { [ "$major" -eq "$2" ] && [ "$minor" -ge "$3" ]; }
}

use_bun() {
  case "${OPENCODE_COMPANION_RUNTIME:-}" in
    node) return 1 ;;
    bun) return 0 ;;
  esac
  command -v bun >/dev/null 2>&1 && version_at_least "$(bun --version 2>/dev/null)" 1 4
}

if use_bun; then
  exec bun "$script" "$@"
fi

node_version=$(node --version 2>/dev/null)
if ! version_at_least "$node_version" 22 6; then
  echo "opencode-companion: Node.js 22.6 or later, or Bun 1.4 or later, is required (node: ${node_version:-not found})." >&2
  exit 1
fi
# Node 22.6 to 22.17 runs TypeScript sources (also a TypeScript script) only with this flag.
strip=
[ "$script" = "$source" ] && strip=1
if [ "$name" = script-runner.mjs ]; then
  case "${1:-}" in
    *.ts | *.mts | *.cts) strip=1 ;;
  esac
fi
if [ -n "$strip" ]; then
  exec node --experimental-strip-types --disable-warning=ExperimentalWarning "$script" "$@"
fi
exec node "$script" "$@"
