#!/usr/bin/env bash
# Marketplace preparation for opencode-plugin-cc (install explicitly in Claude Code).
# Clones the built plugin from the `release` branch, or from the ref in
# OPENCODE_PLUGIN_REF (such as opencode--v2.3.0), and registers the marketplace.
# Usage (inside Claude Code):
#   ! curl -fsSL https://raw.githubusercontent.com/CTroncoso11/opencode-plugin-cc/main/install.sh | bash
#
# Or clone + run locally:
#   ! bash <(curl -fsSL https://raw.githubusercontent.com/CTroncoso11/opencode-plugin-cc/main/install.sh)

set -euo pipefail

REPO="CTroncoso11/opencode-plugin-cc"
PLUGIN_NAME="opencode"
MARKETPLACE_NAME="ctroncoso-opencode-plugin-cc"
REF="${OPENCODE_PLUGIN_REF:-release}"

CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
MARKETPLACES_DIR="$CLAUDE_DIR/plugins/marketplaces"
KNOWN_MKT="$CLAUDE_DIR/plugins/known_marketplaces.json"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[opencode-plugin]${NC} $1"; }
warn()  { echo -e "${YELLOW}[opencode-plugin]${NC} $1"; }
error() { echo -e "${RED}[opencode-plugin]${NC} $1"; exit 1; }

# --- Pre-checks ---
[ -d "$CLAUDE_DIR" ] || error "Claude Code directory not found at $CLAUDE_DIR. Is Claude Code installed?"
command -v node >/dev/null || error "Node.js 22.6 or later is required."
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 6) ? 0 : 1)' || error "Node.js 22.6 or later is required."

mkdir -p "$MARKETPLACES_DIR"

# --- Step 1: Clone marketplace ---
MKT_DIR="$MARKETPLACES_DIR/$MARKETPLACE_NAME"

# clone_ref <dir>: shallow clone of $REF, SSH first, then HTTPS.
clone_ref() {
  git clone -q --depth 1 --branch "$REF" "git@github.com:$REPO.git" "$1" 2>/dev/null ||
    git clone -q --depth 1 --branch "$REF" "https://github.com/$REPO.git" "$1" 2>/dev/null
}

if [ -d "$MKT_DIR/.git" ]; then
  info "Marketplace already exists, updating it to $REF..."
  TMP_DIR="$MARKETPLACES_DIR/.$MARKETPLACE_NAME.tmp"
  rm -rf "$TMP_DIR"
  if clone_ref "$TMP_DIR"; then
    rm -rf "$MKT_DIR"
    mv "$TMP_DIR" "$MKT_DIR"
  else
    rm -rf "$TMP_DIR"
    warn "Could not fetch $REF; keeping the existing marketplace."
  fi
elif [ -d "$MKT_DIR" ]; then
  warn "$MKT_DIR is not a git checkout; keeping it as it is."
else
  info "Cloning $REF of the marketplace from GitHub..."
  clone_ref "$MKT_DIR" || error "Failed to clone $REF of $REPO. Please check your network and GitHub access."
fi

# --- Step 2: Read plugin version ---
PLUGIN_JSON="$MKT_DIR/plugins/$PLUGIN_NAME/.claude-plugin/plugin.json"
[ -f "$PLUGIN_JSON" ] || error "plugin.json not found at $PLUGIN_JSON"

VERSION=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$PLUGIN_JSON" 2>/dev/null || echo "1.0.0")
NOW=$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")

info "Plugin version: $VERSION"

# --- Step 3: Register marketplace in known_marketplaces.json ---
if [ ! -f "$KNOWN_MKT" ]; then
  echo '{}' > "$KNOWN_MKT"
fi

# Paths go in as arguments, never into the script text.
node -e '
const fs = require("fs");
const path = require("path");
const [file, name, repo, ref, location, now] = process.argv.slice(1);
const data = JSON.parse(fs.readFileSync(file, "utf8"));
data[name] = { source: { source: "github", repo, ref }, installLocation: path.resolve(location), lastUpdated: now };
fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
' "$KNOWN_MKT" "$MARKETPLACE_NAME" "$REPO" "$REF" "$MKT_DIR" "$NOW" || warn "Could not update known_marketplaces.json (non-fatal)"

# --- Done ---
echo ""
info "Marketplace ready. The plugin has not been installed or enabled by this script."
echo ""
echo -e "  ${GREEN}Next step:${NC} Run this command inside Claude Code:"
echo ""
echo -e "    ${YELLOW}/plugin install $PLUGIN_NAME@$MARKETPLACE_NAME${NC}"
echo ""
echo -e "  Choose your installation scope, then reload and verify:"
echo ""
echo -e "    ${YELLOW}/reload-plugins${NC}"
echo -e "    ${YELLOW}/opencode:setup${NC}"
echo ""
