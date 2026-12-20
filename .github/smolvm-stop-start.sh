#!/usr/bin/env bash
set -euo pipefail

prefix=$1
image=mirror.gcr.io/library/ubuntu@sha256:f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7
dir=$RUNNER_TEMP/stop-start
node=$(command -v node)

sockets=$(sudo mktemp -d /run/cbx.XXXXXXXX)
state=$(sudo mktemp -d /srv/cbx.XXXXXXXX)
plane=$(sudo mktemp -d /srv/cbx.XXXXXXXX)
sudo install -m 600 /dev/null "$plane/hosts"
mkdir -p "$dir/home/.config/clankerbox"
cat > "$dir/host.json" <<JSON
{ "id": "smolvm-1", "controlPlane": { "socket":"$sockets/server" }, "stateDir": "$state",
  "bases": { "ubuntu": "$image" }, "runtime": { "smolvm": { "prefix": "$prefix" } } }
JSON
cat > "$dir/server.json" <<JSON
{ "listen": { "socket":"$sockets/server" }, "stateDir": "$plane",
  "publish": { "tcp": { "address": "127.0.0.1", "host": "127.0.0.1", "firstPort": 20000, "lastPort": 20001 } } }
JSON
echo "{\"socket\":\"$sockets/server\"}" > "$dir/home/.config/clankerbox/config.json"

start_server() {
  sudo "$node" apps/server/dist/clankerbox-server.mjs --config "${1:-$dir/server.json}" >> "$dir/server.log" 2>&1 &
  server=$!
}

stop() {
  sudo kill -TERM "$1" 2>/dev/null || true
  wait "$1" || true
}

finish() {
  stop "$server"
  stop "$host"
  echo "--- host log"; tail -60 "$dir/host.log" | sed '/^clankerbox-server host approve /d'
  echo "--- server log"; tail -30 "$dir/server.log"
}

start_host() {
  sudo "$node" apps/host/dist/clankerbox-host.mjs "$@" --config "$dir/host.json" >> "$dir/host.log" 2>&1 &
  host=$!
}

state_modes() {
  sudo stat -c '%n %u:%g %a' "$state" "$state/control" "$state/control/identity" "$state/control/host.lock" "$plane" "$sockets"
  test "$(sudo stat -c '%u:%a' "$state/control")" = 0:700
  test "$(sudo stat -c '%u:%a' "$state/control/identity")" = 0:600
}

start_server
: > "$dir/host.log"
start_host join
trap finish EXIT

for _ in $(seq 60); do
  verifier=$(sed -nE 's/^clankerbox-server host approve smolvm-1 ([0-9a-f]{64}) --config server[.]json$/\1/p' "$dir/host.log")
  [[ -n "$verifier" ]] && break
  sleep 1
done
[[ "$verifier" =~ ^[0-9a-f]{64}$ ]]
stop "$host"
: > "$dir/host.log"
start_host
for _ in $(seq 60); do
  grep -q 'waiting for authorization' "$dir/host.log" && break
  sleep 1
done
grep -q 'waiting for authorization' "$dir/host.log"

operator() {
  sudo "$node" apps/server/dist/clankerbox-server.mjs host "$1" smolvm-1 "${@:2}" --config "$dir/server.json"
}
operator approve "$verifier"

cb() { sudo env HOME="$dir/home" XDG_CONFIG_HOME="$dir/home/.config" "$node" apps/cli/dist/clankerbox.mjs "$@"; }

wait_for_host() {
  for _ in $(seq 60); do
    if cb hosts --json 2>/dev/null | jq -e --arg state "$1" 'any(.hosts[]; .id == "smolvm-1" and .state == $state)' >/dev/null; then return; fi
    sleep 2
  done
  cb hosts --json
  return 1
}
wait_for_host up
state_modes

"$node" --input-type=module - "$sockets/server" <<'JS'
import {connect} from "node:net";
connect(process.argv[2]).on("connect", () => process.exit(1)).on("error", error => {
  if (error.code !== "EACCES") throw error;
});
JS
cat > "$dir/web.yaml" <<'YAML'
source: {type: base, platform: linux, name: ubuntu}
cpu: 3
memoryMiB: 2048
diskGiB: 20
build: {script: ./build.sh}
beforeSnapshot: {script: ./finish.sh}
YAML
cat > "$dir/build.sh" <<'SCRIPT'
#!/bin/sh -e
test "$(id -un)" = admin
test "$PWD" = "$HOME"
echo built > stage
cat > api <<'PERL'
use IO::Socket::INET;
my $server = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => 8000, Listen => 1, ReuseAddr => 1) or die $!;
while (my $client = $server->accept) {
  while (<$client>) { last if /^\r?$/ }
  print $client "HTTP/1.0 200 OK\r\n\r\napi-$$\n";
  close $client;
}
PERL
cat > start <<'PERL'
use JSON::PP;
my $mux = '/var/lib/clankerbox/clankermux';
my $list = qx{$mux --json list};
die if $?;
my @live = grep { $_->{label} eq 'project-api' && $_->{status} =~ /^(running|draining)$/ } @{decode_json($list)};
if (!@live) {
  my $id = qx{$mux create --label project-api --cwd /home/admin -- perl api};
  die if $?;
  open my $file, '>', 'session' or die;
  print $file $id;
} else {
  die unless @live == 1 && $live[0]->{status} eq 'running' && $live[0]->{pid};
}
exit 23 unless -e 'repaired';
PERL
cat > ready <<'PERL'
use IO::Socket::INET;
my $client;
until ($client = IO::Socket::INET->new(PeerAddr => '127.0.0.1:8000')) { sleep 1 }
print $client "GET / HTTP/1.0\r\n\r\n";
my @lines = <$client>;
die unless $lines[-1] =~ /^api-(\d+)$/;
open my $file, '>', 'healthy' or die;
print $file $1;
PERL
SCRIPT
cat > "$dir/finish.sh" <<'SCRIPT'
test "$(cat stage)" = built && echo finished > stage
SCRIPT
cat > "$dir/flush.yaml" <<'YAML'
initialize: {argv: [/bin/sh, -ec, 'test "$(id -un)" = admin && test "$PWD" = /home/admin && mkdir initialized'], timeoutSeconds: 30}
start: {argv: [perl, start], timeoutSeconds: 30}
ready: {argv: [perl, ready], timeoutSeconds: 30}
beforeStop: {argv: [/bin/sh, -c, 'echo stopped >> /home/admin/stage; sync'], timeoutSeconds: 30}
YAML
cb hooks save "$dir/flush.yaml"

native_copy() {
  local copy
  copy=$(sudo find "$state/copies" -mindepth 1 -maxdepth 1 -type d)
  sudo test -s "$copy/machine.smolmachine" || return 1
  echo "$copy"
}

wait_until_reclaimed() {
  for _ in $(seq 60); do
    if sudo test ! -e "$1"; then return; fi
    sleep 1
  done
  echo "Snapshot copy still present: $1" >&2
  return 1
}

cb snapshot build "$dir/web.yaml"
original=$(native_copy)
sudo stat -c '%n %u:%g %a' "$state/copies" "$original" "$original/machine.smolmachine"
test "$(sudo stat -c '%u:%a' "$original")" = 0:700
create() { cb create --snapshot web "$@" --cpu 2 --memory-mib 2048 --disk-gib 20 --json | jq -er .id; }
first=$(create --hooks flush)
cb get "$first" --json | jq -e '.startup == {"_tag":"notReady", "hook":"start", "reason":{"_tag":"exit", "status":23}}'
session=$(cb exec "$first" -- cat /home/admin/session)
api_pid=$(cb terminal inspect "$first" "$session" --user admin | jq -er .pid)
cb exec "$first" --user admin -- touch /home/admin/repaired
cb retry "$first" --json | jq -e '.startup._tag == "ready"'
test "$(cb exec "$first" -- cat /home/admin/session)" = "$session"
test "$(cb exec "$first" -- cat /home/admin/healthy)" = "$api_pid"
echo "Retry reused admin terminal $session and its HTTP service (PID $api_pid)"
cb exec "$first" -- sh -c 'echo root-marker > /root/marker && mkdir -p /workspace && echo workspace-marker > /workspace/marker && sync'

held=$(cb terminal run "$first" --keep-awake --cwd /tmp -- sh -ec 'exec "$@"' sh perl -MPOSIX -e '
  die unless $> == 0;
  my $uid = getpwnam("admin") or die;
  POSIX::setuid($uid) or die $!;
  alarm 300;
  exec "sh", "-ec", q{read -r key; echo "$key-$$-$(id -un)"; exit 17};
')
leader=$(cb terminal inspect "$first" "$held" | jq -er .pid)

wait_for_observer() {
  cb exec "$first" -- sh -ec '
    uid=$(id -u admin)
    for i in $(seq 1 300); do
      if grep -Eq "^Uid:[[:space:]]+$uid[[:space:]]+$uid[[:space:]]" "/proc/$1/status"; then
        for proc in /proc/[0-9]*; do
          if test "$proc" != "${2-}" &&
             grep -qsE "^Pid:[[:space:]]+$1$" "$proc"/fdinfo/* &&
             test "$(readlink "$proc/exe")" = /var/lib/clankerbox/guest; then
            echo "$proc"
            exit 0
          fi
        done
      fi
      sleep .1
    done
    exit 1
  ' sh "$leader" "$@"
}

expect_held() {
  if cb stop "$first" --json > "$dir/refusal.json"; then exit 1; fi
  jq -e '.error.tag == "Held"' "$dir/refusal.json"
}

wait_for_idle_stop() {
  local machine
  for _ in $(seq 120); do
    machine=$(cb get "$first" --json)
    if jq -e '.phase == "settled" and .desired == "stopped" and .state == "stopped"' <<< "$machine" >/dev/null; then
      return
    fi
    sleep 3
  done
  echo "Machine did not idle-stop: $machine" >&2
  return 1
}

watcher=$(wait_for_observer)
expect_held
stop "$server"
jq '.idleStopSeconds = 15' "$dir/server.json" > "$dir/idle.json"
start_server "$dir/idle.json"
wait_for_host up
wait_for_observer "$watcher"
expect_held
cb terminal send "$first" "$held" $'done\n'
cb terminal follow "$first" "$held" --timeout-ms 10000 | jq -er 'select(.exit.code == 17) | .data' | base64 -d | tr -d '\r' | grep -Fx "done-$leader-admin"
wait_for_idle_stop
echo "Terminal PID $leader kept its hold across exec, a switch to admin and server restart. The idle timeout stopped the machine after the command exited."

stop "$server"
start_server
wait_for_host up
second=$(create)
test "$first" != "$second"
cb exec "$second" -- sh -c 'test ! -e /root/marker && test ! -e /workspace/marker && echo private > /root/marker && chmod 600 /root/marker && sync'
cb stop "$second"
cb snapshot build "$dir/web.yaml"
wait_until_reclaimed "$original"
replacement=$(native_copy)
cb snapshot delete web
wait_until_reclaimed "$replacement"

cb publish "$first" 22 --tcp >"$dir/first-address" &
publishing=$!
second_address=$(cb publish "$second" 22 --tcp)
wait "$publishing"
first_address=$(<"$dir/first-address")
test "$first_address" != "$second_address"

stop "$server"
start_server
wait_for_host up

cb start "$first" --json | jq -e '.startup._tag == "ready"'
test "$(cb exec "$first" -- cat /home/admin/stage)" = "$(printf 'finished\nstopped')"
test "$(cb exec "$first" -- cat /root/marker /workspace/marker)" = "$(printf 'root-marker\nworkspace-marker')"
stop "$host"
state_modes
start_host
wait_for_host up
state_modes
cb exec "$first" -- uname -smr
cb exec "$first" -- cat /etc/os-release
test "$(cb exec "$first" -- cat /var/lib/clankerbox/machine-id)" = "$first"
test "$(cb exec "$first" -- sha256sum /var/lib/clankerbox/guest | cut -d ' ' -f 1)" = "$(cat apps/host/guests/linux-x64.sha256)"
echo "Verified guest $(jq -r .version apps/host/package.json) after host reconnect"

serve_id() {
  rm -f "$dir/guest-ready"
  cb exec "$1" --timeout 60s -- perl -MIO::Socket::INET -e '
    my $server = IO::Socket::INET->new(LocalAddr => "127.0.0.1", LocalPort => 22, Listen => 1, ReuseAddr => 1) or die $!;
    $| = 1;
    print "ready\n";
    my $client = $server->accept or die $!;
    open my $id, "<", "/var/lib/clankerbox/machine-id" or die $!;
    my $body = <$id>;
    while (<$client>) { last if /^\r?$/ }
    print $client "HTTP/1.0 200 OK\r\n\r\n$body";
  ' >"$dir/guest-ready" &
  service=$!
  for _ in {1..60}; do
    [[ -s "$dir/guest-ready" ]] && break
    sleep .25
  done
  grep -qx ready "$dir/guest-ready"
}

cb start "$second"
serve_id "$first"
first_service=$service
serve_id "$second"
test "$(curl --noproxy '*' --max-time 10 -fsS "http://$first_address/")" = "$first"
test "$(curl --noproxy '*' --max-time 10 -fsS "http://$second_address/")" = "$second"
wait "$first_service"
wait "$service"
cb unpublish "$(cb endpoints "$second" --json | jq -er '.endpoints[0].endpointId')"
echo "Competing publications still served each guest's own ID on loopback port 22 after restart"

cb exec "$first" -- sh -c 'echo different > /var/lib/clankerbox/instance'
if cb exec "$first" --json -- touch /root/unverified > "$dir/refusal.json"; then exit 1; fi
jq -e '.error.tag == "GuestUnavailable" and .error.reason == "identity" and .error.retryable == false' "$dir/refusal.json"
cb stop "$first"
if cb start "$first" --json > "$dir/refusal.json"; then exit 1; fi
jq -e '.error.tag == "GuestUnavailable" and .error.reason == "identity"' "$dir/refusal.json"
sm() {
  sudo env HOME="$state/smolvm" SMOLVM_DATA_DIR="$state/smolvm" SMOLVM_USAGE=0 "$prefix/smolvm" machine "$@"
}
native=$(sm ls --json | jq -er --arg id "$first" '.[] | .name | select(startswith("cbx-" + $id + "-"))')
sm exec --name "$native" --user root -- sh -c 'test ! -e /root/unverified && test "$(cat /var/lib/clankerbox/instance)" = different'
cb delete "$first"

operator revoke
wait_for_host unreachable
cb get "$second" --json | jq -e '.state == "unknown" and .phase == "waiting"'
if cb exec "$second" --json -- true > "$dir/refusal.json"; then exit 1; fi
jq -e '.error.tag == "Unavailable" and .error.action == "session"' "$dir/refusal.json"
operator restore "$verifier"
wait_for_host draining
test "$(cb exec "$second" -- cat /var/lib/clankerbox/machine-id)" = "$second"
test "$(cb exec "$second" -- cat /root/marker)" = private
operator resume
wait_for_host up
echo "Two machines kept independent edits across snapshot replacement, deletion and restart"

native=$(sm ls --json | jq -er --arg id "$second" '.[] | .name | select(startswith("cbx-" + $id + "-"))')
test "$(cb exec "$second" --user admin -- id -un)" = admin
(
  cd apps/server
  sudo env "PATH=$PATH" CLANKERBOX_LIVE=1 CLANKERBOX_GUEST_PREBUILT=1 CLANKERBOX_TEST_SOCKET="$sockets/server" CLANKERBOX_TEST_MACHINE="$second" \
    vp test run tests/session.test.ts -t 'guest commands' --reporter=default --reporter=json --outputFile.json="$dir/exec.json"
  jq -e '[.testResults[].assertionResults[] | select(.status == "passed")] | length == 1' "$dir/exec.json"
)
(
  cd apps/server
  sudo env "PATH=$PATH" CLANKERBOX_LIVE=1 CLANKERBOX_GUEST_PREBUILT=1 CLANKERBOX_TEST_SOCKET="$sockets/server" CLANKERBOX_TEST_MACHINE="$second" \
    vp test run tests/terminal.test.ts --reporter=default --reporter=json --outputFile.json="$dir/terminals.json"
  jq -e '.numPassedTests > 0' "$dir/terminals.json"
)
cut_bridge() {
  bridge=$(ps -eww -o pid=,args= | awk -v bin="$prefix/smolvm-bin" -v vm="$native" '$2 == bin && $3 == "machine" && $4 == "exec" && $5 == "--name" && $6 == vm { print $1 }')
  [[ "$bridge" =~ ^[0-9]+$ ]]
  sudo kill -KILL "$bridge"
  if wait "$1"; then exit 1; fi
}
terminal=$(cb terminal run "$second" --user admin --cwd /tmp -- sh -ec '
  test "$(id -un)" = admin
  saved=held-$$
  read -r key
  echo "$key-$saved"
  exit 17
')
pid=$(cb terminal inspect "$second" "$terminal" --user admin | jq -er .pid)
cb exec "$second" --timeout 120s -- sh -ec '
  cd /root
  echo $$ > parent
  setsid sh -ec '\''trap "" TERM; echo $$ > isolated; while :; do echo tick >> ticks; sleep .25; done'\'' &
  until test -s ticks; do sleep .05; done
  echo ready
  wait
' >"$dir/active" &
active=$!
for i in $(seq 1 60); do
  grep -qx ready "$dir/active" && break
  sleep .25
done
grep -qx ready "$dir/active"
cut_bridge "$active"
sm exec --name "$native" --user root -- sh -ec '
  cd /root
  parent=$(cat parent)
  child=$(cat isolated)
  gone() { ! test -e "/proc/$1/stat" || grep -q ") [ZX] " "/proc/$1/stat"; }
  for i in $(seq 1 300); do
    if gone "$parent" && gone "$child"; then
      before=$(wc -l <ticks)
      sleep 1
      test "$before" = "$(wc -l <ticks)"
      exit 0
    fi
    sleep .25
  done
  exit 1
'
echo "Killing the smolvm bridge ended the command and its TERM-ignoring new-session child without late writes"
cb terminal follow "$second" "$terminal" --user admin --timeout-ms 60000 >"$dir/follow" &
following=$!
sm exec --name "$native" --user root -- sh -ec '
  for i in $(seq 1 200); do
    for proc in /proc/[0-9]*; do
      if test "$(readlink "$proc/exe" || :)" = /var/lib/clankerbox/guest && grep -aq -- --terminal "$proc/cmdline"; then exit 0; fi
    done
    sleep .1
  done
  exit 1
'
cut_bridge "$following"
test "$(cb terminal inspect "$second" "$terminal" --user admin | jq -er .pid)" = "$pid"
cb terminal send "$second" "$terminal" $'resumed\n' --user admin
cb terminal follow "$second" "$terminal" --user admin --timeout-ms 10000 | jq -er 'select(.exit.code == 17) | .data' | base64 -d | tr -d '\r' | grep -Fx "resumed-held-$pid"
echo "The admin terminal kept its PID and shell variable across disconnects and a hard cut during follow"
cb file upload "$second" "$dir/web.yaml" /tmp/web.yaml --user admin
test "$(cb exec "$second" -- stat -c %U:%a /tmp/web.yaml)" = admin:600
cb file download "$second" /tmp/web.yaml - --user admin | cmp "$dir/web.yaml" -
if cb file download "$second" /root/marker - --user admin; then exit 1; fi
(
  cd apps/server
  sudo env "PATH=$PATH" CLANKERBOX_LIVE=1 CLANKERBOX_GUEST_PREBUILT=1 CLANKERBOX_TEST_SOCKET="$sockets/server" CLANKERBOX_TEST_MACHINE="$second" \
    vp test run tests/session.test.ts -t 'guest files' --reporter=default --reporter=json --outputFile.json="$dir/session.json" &
  test_pid=$!
  while [[ -d /proc/$test_pid ]]; do
    ps -eww -o rss=,args= | awk -v bin="$prefix/smolvm-bin" -v vm="$native" '$2 == bin && $3 == "machine" && $4 == "exec" && $5 == "--name" && $6 == vm { print $1 }'
    sleep 0.05
  done > "$dir/bridge-rss"
  wait "$test_pid"
  jq -e '[.testResults[].assertionResults[] | select(.status == "passed")] | length == 1' "$dir/session.json"
  awk 'NR==1 { min=$1 } $1>max { max=$1 } $1<min { min=$1 } END { if (!NR) { print "No RSS samples for smolvm exec"; exit 1 } print "smolvm exec RSS (KiB):", min, "to", max, "over", NR, "samples" }' "$dir/bridge-rss"
)
serve_id "$second"
cb forward "$second" 22 >"$dir/address" &
forward=$!
for _ in {1..60}; do
  [[ -s "$dir/address" ]] && break
  sleep .25
done
grep -Eq '^127\.0\.0\.1:[0-9]+$' "$dir/address"
test "$(curl --max-time 10 -fsS "http://$(cat "$dir/address")/")" = "$second"
wait "$service"
echo "Forwarded HTTP from the second guest's loopback port 22"
cb stop "$second"
if wait "$forward"; then exit 1; else test "$?" = 1; fi
vm=$(sm data-dir --name "$native")
[[ "$vm" == "$state/"* ]]
disk=$(sudo find "$vm" -maxdepth 1 \( -name storage.qcow2 -o -name storage.raw \))
sudo mv "$disk" "$state/held-storage"
sm status --name "$native" --json | jq -e '.state == "stopped"'
cb get "$second" --json | jq -e '.state == "missing"'
if cb start "$second" --json > "$dir/start.json"; then exit 1; fi
jq -e '.error.tag == "Missing"' "$dir/start.json"
sudo test ! -e "$vm/storage.qcow2"
sudo test ! -e "$vm/storage.raw"
cb delete "$second"
sudo test ! -e "$vm"
echo "A machine without its disk refused to start and could still be deleted"
