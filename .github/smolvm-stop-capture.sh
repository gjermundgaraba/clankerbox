#!/usr/bin/env bash
set -euo pipefail

prefix=$1
image=mirror.gcr.io/library/ubuntu@sha256:f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7
dir=$RUNNER_TEMP/stop-capture
node=$(command -v node)

sockets=$(sudo mktemp -d /run/cbx.XXXXXXXX)
mkdir -p "$dir/home/.config/clankerbox"
ssh-keygen -q -t ed25519 -N '' -f "$dir/key"
cat > "$dir/host.json" <<JSON
{ "id": "smolvm-1", "listen": { "socket":"$sockets/host" }, "publish": { "address":"127.0.0.1" }, "stateDir": "/srv/cbx/smolvm",
  "bases": { "ubuntu": "$image" }, "runtime": { "smolvm": { "prefix": "$prefix" } } }
JSON
cat > "$dir/server.json" <<JSON
{ "listen": { "socket":"$sockets/server" }, "stateDir": "state", "authorizedKeys": "key.pub",
  "hosts": [{ "id": "smolvm-1", "socket":"$sockets/host" }] }
JSON
echo "{\"socket\":\"$sockets/server\"}" > "$dir/home/.config/clankerbox/config.json"

sudo mkdir -p /srv/cbx
sudo "$node" apps/host/dist/clankerbox-host.mjs --config "$dir/host.json" > "$dir/host.log" 2>&1 &
sudo "$node" apps/server/dist/clankerbox-server.mjs --config "$dir/server.json" > "$dir/server.log" 2>&1 &
trap 'echo "--- host log"; tail -60 "$dir/host.log"; echo "--- server log"; tail -30 "$dir/server.log"' EXIT

cb() { sudo env HOME="$dir/home" XDG_CONFIG_HOME="$dir/home/.config" CLANKERBOX_SSH_CONFIG=false "$node" apps/cli/dist/clankerbox.mjs "$@"; }

wait_until_host_listed_up() {
  for _ in $(seq 60); do
    if cb hosts 2>/dev/null | grep -qE '^smolvm-1 +up +smolvm '; then return; fi
    sleep 2
  done
  cb hosts | grep -qE '^smolvm-1 +up +smolvm '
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
cb create dev --base ubuntu --runtime smolvm --size small
cb exec dev -- sh -c 'echo root-marker > /root/marker && mkdir -p /workspace && echo workspace-marker > /workspace/marker && sync'
cb stop dev --capture snap
cb get dev | tee /dev/stderr | grep -qE '\bstopped\b'
cb checkpoint get snap | tee /dev/stderr | grep -qE '\bready\b'
cb restore snap restored
test "$(cb exec restored -- cat /root/marker /workspace/marker)" = "$(printf 'root-marker\nworkspace-marker')"

cb delete restored
cb delete dev
cb checkpoint delete snap
echo "stop --capture of a running smolvm machine, and its restore, held /root and /workspace"
