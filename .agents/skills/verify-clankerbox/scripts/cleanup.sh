#!/bin/sh
set -eu
. "$(dirname "$0")/common.sh"
use_run "$@"

if pid=$(server_pid); then
  stop "$pid"
fi

for file in "$run"/hosts/*.pid; do
  [ -e "$file" ] || continue
  if pid=$(serving "$file"); then
    stop "$pid"
  fi
done

echo "stopped $run; evidence in $evidence"
