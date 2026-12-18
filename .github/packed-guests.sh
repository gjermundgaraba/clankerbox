#!/usr/bin/env bash
set -euo pipefail
packed=$(mktemp -d)
trap 'rm -rf "$packed"' EXIT
vp exec pnpm --filter ./apps/host pack --pack-destination "$packed"
tar -xzf "$packed/"*.tgz -C "$packed"
bash apps/guest/test.sh "$packed/package"
