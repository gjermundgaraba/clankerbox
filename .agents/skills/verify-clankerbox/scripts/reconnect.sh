#!/usr/bin/env bash
set -euo pipefail

scripts=$(dirname "$0")
. "$scripts/common.sh"
run=$("$scripts/launch.sh" tart)
trap '"$scripts/cleanup.sh" "$run"' EXIT

cb() { "$scripts/cb.sh" "$run" "$@"; }
wait_for_host() {
  for _ in {1..40}; do
    if cb hosts --json | jq -e --arg state "$1" 'any(.hosts[]; .id == "tart-1" and .state == $state)' >/dev/null; then
      return
    fi
    sleep 0.5
  done
  cb hosts --json
  return 1
}

host=$(host_pid tart-1)
plane=$(server_pid)
cb hosts --json | jq -e '.hosts[] | select(.id == "tart-1" and .state == "up" and .runtime == "tart" and (.bases | index("macos")))'
cb snapshot build "$run/recipes/web.yaml"
id=$(cb create --snapshot web --cpu 2 --memory-mib 4096 --disk-gib 80)
remote=$(cb exec "$id" -- sh -ec 'echo "${CLANKERBOX_ROOT:?}/marker"')
dd if=/dev/urandom of="$run/input" bs=1048576 count=32
cb file upload "$id" "$run/input" "$remote"

cut_after_first_byte() {
  dd bs=1 count=1 >"$run/prefix" &&
    test -s "$run/prefix" &&
    "$scripts/fault.sh" "$run" disconnect-host tart-1 &&
    cat >>"$run/prefix"
}

if HOME=$(cat "$run/home") env -u XDG_CONFIG_HOME perl -e 'alarm 60; exec @ARGV' \
    "$node" "$cli" file download "$id" "$remote" - | cut_after_first_byte; then
  echo "Download succeeded despite link loss" >&2
  exit 1
else
  test "${PIPESTATUS[*]}" = "1 0"
fi
bytes=$(wc -c <"$run/prefix" | tr -d ' ')
test "$bytes" -lt "$(wc -c <"$run/input")"
head -c "$bytes" "$run/input" | cmp - "$run/prefix"

wait_for_host unreachable
cb get "$id" --json | jq -e '.state == "unknown" and .phase == "waiting"'
"$scripts/fault.sh" "$run" reconnect-host tart-1
wait_for_host up
test "$(host_pid tart-1)" = "$host"
test "$(server_pid)" = "$plane"
cb get "$id" --json | jq -e '.state == "running"'
cb file download "$id" "$remote" "$run/output"
cmp "$run/input" "$run/output"
echo "Download cut after $bytes bytes; same machine and contents after redial without a restart"
cb delete "$id"
