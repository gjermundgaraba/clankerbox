#!/bin/sh
set -eu
. "$(dirname "$0")/common.sh"

usage() {
  echo "usage: launch.sh [runtime | runtime:hosts[,runtime:hosts...]] [ram-budget-mib] [hosts], each runtime smolvm, tart, fixed or boat" >&2
  exit 2
}

fleet=${1:-smolvm}
budget=${2:-}
case $fleet in
  *:*) [ -z "${3:-}" ] || usage ;;
  *) fleet=$fleet:${3:-1} ;;
esac

set -f
IFS=,
for entry in $fleet; do
  case $entry in
    smolvm:* | tart:* | fixed:* | boat:*) ;;
    *) usage ;;
  esac
  case ${entry#*:} in
    '' | *[!0-9]* | 0*) usage ;;
  esac
done
unset IFS

run=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/verify-clankerbox.XXXXXX")" && pwd)
evidence=$run/evidence
unset starting
scripts=$(cd "$(dirname "$0")" && pwd)

failed() {
  status=$?
  trap - EXIT INT HUP TERM
  set +e
  if [ -n "${starting:-}" ]; then
    stop "$starting"
  fi
  "$scripts/cleanup.sh" "$run" >&2 || echo "launch: check $run; evidence in $evidence" >&2
  exit "$status"
}

trap failed EXIT
trap 'exit 130' INT
trap 'exit 129' HUP
trap 'exit 143' TERM
mkdir -m 700 "$evidence" "$run/hosts" "$run/server-state"
(umask 077; set -C; : > "$run/server-state/hosts")
echo '{"stateDir":"server-state","listen":{"socket":"server.sock"}}' >"$run/server.json"
echo "${fleet%%:*}" >"$run/runtime"
echo "$budget" >"$run/budget"

fail() {
  echo "launch: $1; its log:" >&2
  cat "$2" >&2
  exit 1
}

sources >"$evidence/sources"
cd "$repo"
vp run guest >"$evidence/build.log" 2>&1 || fail "the guest build failed" "$evidence/build.log"
vp run @gjermundgaraba/clankerbox#build >>"$evidence/build.log" 2>&1 || fail "the build failed" "$evidence/build.log"
vp run @gjermundgaraba/clankerbox-server#build >>"$evidence/build.log" 2>&1 || fail "the server build failed" "$evidence/build.log"

start_server
expected=
IFS=,
for entry in $fleet; do
  unset IFS
  runtime=${entry%%:*}
  if [ "$runtime" = boat ] && [ ! -e "$run/hosts/boat-api.pid" ]; then
    start "$run/hosts/boat-api.pid" "$evidence/boat-api.log" apps/host/tests/boat/serve.ts "$run" --api
  fi
  started=0
  while [ "$started" -lt "${entry#*:}" ]; do
    started=$((started + 1))
    number=1
    while [ -e "$run/hosts/$runtime-$number.runtime" ]; do number=$((number + 1)); done
    id=$runtime-$number
    echo "$runtime" >"$run/hosts/$id.runtime"
    start_gate "$id"
    CLANKERBOX_FAKE_JOIN=1 start_host "$id"
    "$node" apps/server/dist/clankerbox-server.mjs host approve "$id" \
      "$(cat "$run/hosts/$id.verifier")" --config "$run/server.json" >>"$evidence/transcript.txt"
    expected="${expected:+$expected,}$id"
  done
done

tries=0
while :; do
  listing=$("$scripts/cb.sh" "$run" hosts --json)
  if printf '%s' "$listing" | "$node" -e '
    const { hosts } = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    if (hosts.map(host => host.id).join(",") !== process.argv[1] ||
        hosts.some(host => host.state !== "up")) process.exitCode = 1
  ' "$expected"; then
    break
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then
    fail "not all hosts came up" "$evidence/transcript.txt"
  fi
  sleep 0.5
done
echo "control plane at $(cat "$run/server.ready")" >&2
echo "$run"
trap - EXIT INT HUP TERM
