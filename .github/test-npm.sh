#!/usr/bin/env bash
set -euo pipefail

vp() {
  if [[ $1 == exec ]]; then
    echo '[{"version":"1.2.3"}]'
  else
    echo "$*"
  fi
}

release() (
  GITHUB_EVENT_NAME=$1
  GITHUB_REF=$2
  source .github/npm.sh
)

for ref in refs/heads/main refs/tags/v1.2.3; do
  test "$(release workflow_dispatch "$ref")" = 'pm publish -r --dry-run --force --no-git-checks'
done
test "$(release push refs/tags/v1.2.3)" = 'pm publish -r --no-git-checks'
if release push refs/tags/v1.2.4; then exit 1; fi
