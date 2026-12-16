#!/usr/bin/env bash
set -euo pipefail

prefix=$1
image=mirror.gcr.io/library/ubuntu@sha256:f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7
dir=$RUNNER_TEMP/stop-start
node=$(command -v node)

sockets=$(sudo mktemp -d /run/cbx.XXXXXXXX)
state=$(sudo mktemp -d /srv/cbx.XXXXXXXX)
mkdir -p "$dir/home/.config/clankerbox"
ssh-keygen -q -t ed25519 -N '' -f "$dir/key"
cat > "$dir/host.json" <<JSON
{ "id": "smolvm-1", "listen": { "socket":"$sockets/host" }, "publish": { "address":"127.0.0.1" }, "stateDir": "$state",
  "bases": { "ubuntu": "$image" }, "runtime": { "smolvm": { "prefix": "$prefix" } } }
JSON
cat > "$dir/server.json" <<JSON
{ "listen": { "socket":"$sockets/server" }, "stateDir": "state", "authorizedKeys": "key.pub",
  "hosts": [{ "id": "smolvm-1", "socket":"$sockets/host" }] }
JSON
echo "{\"socket\":\"$sockets/server\"}" > "$dir/home/.config/clankerbox/config.json"

start_server() {
  sudo "$node" apps/server/dist/clankerbox-server.mjs --config "$dir/server.json" >> "$dir/server.log" 2>&1 &
  server=$!
}

stop() {
  sudo kill -TERM "$1" 2>/dev/null || true
  wait "$1" || true
}

finish() {
  stop "$server"
  stop "$host"
  echo "--- host log"; tail -60 "$dir/host.log"
  echo "--- server log"; tail -30 "$dir/server.log"
}

sudo "$node" apps/host/dist/clankerbox-host.mjs --config "$dir/host.json" > "$dir/host.log" 2>&1 &
host=$!
start_server
trap finish EXIT

cb() { sudo env HOME="$dir/home" XDG_CONFIG_HOME="$dir/home/.config" CLANKERBOX_SSH_CONFIG=false "$node" apps/cli/dist/clankerbox.mjs "$@"; }

wait_until_host_listed_up() {
  for _ in $(seq 60); do
    if cb hosts --json 2>/dev/null | jq -e '.hosts[0].state == "up"' >/dev/null; then return; fi
    sleep 2
  done
  cb hosts --json | jq -e '.hosts[0].state == "up"'
}
wait_until_host_listed_up

for socket in "$sockets/server" "$sockets/host"; do
  "$node" --input-type=module - "$socket" <<'JS'
import {connect} from "node:net";
connect(process.argv[2]).on("connect", () => process.exit(1)).on("error", error => {
  if (error.code !== "EACCES") throw error;
});
JS
done
cat > "$dir/web.yaml" <<'YAML'
source: {type: base, platform: linux, name: ubuntu}
cpu: 3
memoryMiB: 2048
diskGiB: 20
YAML

cb snapshot build "$dir/web.yaml"
create() { cb create --snapshot web --cpu 2 --memory-mib 2048 --disk-gib 20 --json | jq -er .id; }
first=$(create)
cb exec "$first" -- sh -c 'echo root-marker > /root/marker && mkdir -p /workspace && echo workspace-marker > /workspace/marker && sync'
cb stop "$first"
cb get "$first" --json | jq -e '.state == "stopped"'

second=$(create)
test "$first" != "$second"
cb exec "$second" -- sh -c 'test ! -e /root/marker && test ! -e /workspace/marker && echo private > /root/marker && sync'
cb stop "$second"
cb snapshot delete web

stop "$server"
start_server
wait_until_host_listed_up

cb start "$first"
test "$(cb exec "$first" -- cat /root/marker /workspace/marker)" = "$(printf 'root-marker\nworkspace-marker')"
cb delete "$first"

cb start "$second"
test "$(cb exec "$second" -- cat /root/marker)" = private
cb delete "$second"
echo "Two machines kept independent edits across snapshot deletion and restart"
