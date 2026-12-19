#!/usr/bin/env bash
set -euo pipefail

version=$(vp exec pnpm ls -r --depth -1 --json | jq -er '
  [.[] | select(.private | not) | .version] | unique |
  if length == 1 and (.[0] | length > 0) then .[0] else error("expected one public version") end')

if [[ "$GITHUB_EVENT_NAME" == workflow_dispatch ]]; then
  # --force packs even versions already on npm.
  vp pm publish -r --dry-run --force --no-git-checks
elif [[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == "refs/tags/v$version" ]]; then
  vp pm publish -r --no-git-checks
else
  echo "Expected a push of refs/tags/v$version, got $GITHUB_EVENT_NAME on $GITHUB_REF" >&2
  exit 1
fi
