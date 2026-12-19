#!/bin/sh
# Publish a built release tree as one commit on the `release` branch of <remote>,
# tagged opencode--v<version>. Rerunning for a version that is already tagged
# changes nothing.
#
#   sh scripts/publish-release.sh <tree> <version> <source-sha> <remote>
#
# The commit is made in a throwaway repository, so the caller's checkout is not
# touched. Its parent is the current tip of `release`, when there is one.

set -eu

[ $# -eq 4 ] || { echo "usage: publish-release.sh <tree> <version> <source-sha> <remote>" >&2; exit 2; }
tree=$(CDPATH= cd -- "$1" && pwd)
version=$2
source_sha=$3
remote=$4
if [ -d "$remote" ]; then remote=$(CDPATH= cd -- "$remote" && pwd); fi
branch=release
tag="opencode--v$version"

if git ls-remote --exit-code --tags "$remote" "refs/tags/$tag" >/dev/null 2>&1; then
  echo "$tag already exists on the remote; nothing to publish."
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init -q --bare "$work/repo.git"
export GIT_DIR="$work/repo.git"
export GIT_WORK_TREE="$tree"
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-github-actions[bot]}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-41898282+github-actions[bot]@users.noreply.github.com}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
git config core.bare false
git config core.autocrlf false
git config core.filemode false
cd "$tree"

parent=
if git fetch -q --no-tags --depth=1 "$remote" "refs/heads/$branch" 2>/dev/null; then
  parent=$(git rev-parse FETCH_HEAD)
fi

git add --all --force .
# Source maps ship as a separate release asset, never on the branch.
git ls-files -z -- '*.map' | xargs -0 -r git rm -q --cached --
git ls-files -z -- '*.sh' plugins/opencode/scripts/mcp | xargs -0 -r git update-index --chmod=+x --
tree_id=$(git write-tree)

if [ -n "$parent" ] && [ "$(git rev-parse "$parent^{tree}")" = "$tree_id" ]; then
  echo "The tip of $branch already holds this tree; tagging it."
  commit=$parent
else
  commit=$(git commit-tree "$tree_id" ${parent:+-p "$parent"} \
    -m "release: v$version" \
    -m "Built from $source_sha.")
fi
git tag -a "$tag" "$commit" -m "opencode v$version (built from $source_sha)"

git push -q "$remote" "$commit:refs/heads/$branch" "refs/tags/$tag:refs/tags/$tag"
echo "Published $tag ($commit) to $branch."
