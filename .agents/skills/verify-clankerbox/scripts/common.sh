repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
cli=$repo/apps/cli/dist/clankerbox.mjs
node=$(node -p process.execPath)

sources() {
  index=$(mktemp)
  rm "$index"
  (
    cd "$repo" &&
      GIT_INDEX_FILE=$index git add -A -- apps/cli/src apps/cli/vite.config.ts \
        ':(glob)packages/*/src/**' packages/sdk/tests \
        .agents/skills/verify-clankerbox/scripts apps/server/vite.config.ts \
        apps/guest rust-toolchain.toml apps/host/src apps/host/tests apps/server/src apps/server/tests \
        ':(glob)**/package.json' pnpm-lock.yaml pnpm-workspace.yaml \
        tsconfig.base.json ':(exclude)*.test.ts' &&
      GIT_INDEX_FILE=$index git write-tree
  )
  status=$?
  rm -f "$index"
  return "$status"
}

use_run() {
  run=${1:?usage: $(basename "$0") <run-dir> ...}
  run=$(cd "$run" && pwd)
  evidence=$run/evidence
}

serving() {
  [ -r "$1" ] || return 1
  pid=$(cat "$1")
  case "$(ps -ww -o command= -p "$pid" 2>/dev/null) " in
    *"serve.ts $run "*) ;;
    *) return 1 ;;
  esac
  echo "$pid"
}

server_pid() {
  serving "$run/server.pid"
}

host_pid() {
  [ -e "$run/hosts/${1:?host id}.runtime" ] || return 1
  serving "$run/hosts/$1.pid"
}

stop() {
  kill -TERM "$1" 2>/dev/null || return 0
  tries=0
  while kill -0 "$1" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -gt 40 ]; then
      kill -KILL "$1" 2>/dev/null || return 0
      echo "cleanup: process $1 ignored TERM" >&2
      break
    fi
    sleep 0.25
  done
}

start() {
  ready=$1
  log=$2
  shift 2
  rm -f "$ready"
  (cd "$repo" && exec nohup vpx "$@") >>"$log" 2>&1 </dev/null &
  starting=$!
  until [ -s "$ready" ]; do
    kill -0 "$starting" 2>/dev/null || {
      unset starting
      echo "launch: exited before writing $ready; its log:" >&2
      cat "$log" >&2
      return 1
    }
    sleep 0.25
  done
  unset starting
}

start_gate() {
  [ -e "$run/hosts/${1:?host id}.runtime" ] || return 1
  if serving "$run/hosts/$1.gate.pid" >/dev/null; then
    echo "host $1 proxy already running" >&2
    return 1
  fi
  start "$run/hosts/$1.gate.pid" "$evidence/gate-$1.log" \
    apps/server/tests/gate/serve.ts "$run" "$1"
}

start_host() {
  id=${1:?host id}
  host_runtime=$(cat "$run/hosts/$id.runtime")
  program=apps/host/tests/$host_runtime/serve.ts
  [ -e "$repo/$program" ] || program=apps/host/tests/serve.ts
  start "$run/hosts/$id.pid" "$evidence/host-$id.log" \
    "$program" "$run" "$id" "$host_runtime" $(cat "$run/budget")
}

start_server() {
  start "$run/server.ready" "$evidence/server.log" apps/server/tests/serve.ts "$run"
}
