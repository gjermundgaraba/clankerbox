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
cleanup=$(cd "$(dirname "$0")" && pwd)/cleanup.sh

failed() {
  status=$?
  trap - EXIT INT HUP TERM
  set +e
  if [ -n "${starting:-}" ]; then
    stop "$starting"
  fi
  "$cleanup" "$run" >&2 || echo "launch: check $run; evidence in $evidence" >&2
  exit "$status"
}

trap failed EXIT
trap 'exit 130' INT
trap 'exit 129' HUP
trap 'exit 143' TERM
mkdir "$evidence" "$run/hosts"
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
    echo "$runtime" >"$run/hosts/$runtime-$number.runtime"
    start_host "$runtime-$number"
  done
done

start_server
echo "control plane at $(cat "$run/server.ready")" >&2
echo "$run"
trap - EXIT INT HUP TERM
