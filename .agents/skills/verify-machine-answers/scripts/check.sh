#!/bin/sh
set -eu
case ${1:-} in
  '' | --quick) ;;
  *) echo "usage: check.sh [--quick]" >&2; exit 2 ;;
esac
scripts=$(cd "$(dirname "$0")" && pwd)
model=$scripts/../model

work=$(mktemp -d "${TMPDIR:-/tmp}/verify-machine-answers.XXXXXX")
cp "$model/"*.tla "$model/"*.cfg "$work/"
if ! vpx "$scripts/export-chart.ts" "$work/export" || ! cmp "$work/Chart.tla" "$work/export"; then
  rm -rf "$work"
  echo "Check the chart export. Regenerate with vpx $scripts/export-chart.ts" >&2
  exit 1
fi

status=0
check() {
  "$scripts/tlc.sh" "$work" "$1" || status=$?
  if [ ! -e "$work/tlc.out" ]; then
    rm -rf "$work"
    exit "$status"
  fi
  echo "$1:"
  grep -E '^Error: |is violated|were violated|No error has been found|distinct states found|^Finished in' "$work/tlc.out" | tail -4 || true
}

check TwoClients.cfg
if [ "${1:-}" != --quick ]; then
  for config in Holds.cfg IdleStop.cfg IdleWake.cfg Startup.cfg RetryDrift.cfg MachineAnswers.cfg ThreeClients.cfg Drifting.cfg; do
    [ "$status" -eq 0 ] || break
    check "$config"
  done
fi
if [ "$status" -eq 0 ]; then
  rm -rf "$work"
  exit 0
fi
echo "output: $work/tlc.out"
if [ -s "$work/trace.json" ]; then
  echo "counterexample: $work/trace.json"
fi
echo "delete $work once you have read it"
exit "$status"
