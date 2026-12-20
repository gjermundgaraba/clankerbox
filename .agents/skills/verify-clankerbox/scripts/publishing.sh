#!/bin/sh
set -eu
scripts=$(dirname "$0")
. "$scripts/common.sh"
use_run "$@"

jq --argjson tls "$2" --argjson first "$3" --argjson last "$4" '
  .publish = {
    tcp: {address:"127.0.0.1", host:"127.0.0.1", firstPort:$first, lastPort:$last},
    http: {address:"127.0.0.1", port:$tls, domain:"guest.test", cert:"guest.crt", key:"guest.key"}
  }' "$run/server.json" >"$run/publishing.json"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=*.guest.test' \
  -addext 'subjectAltName=DNS:*.guest.test' -keyout "$run/guest.key" -out "$run/guest.crt"
"$scripts/fault.sh" "$run" kill-server
mv "$run/publishing.json" "$run/server.json"
"$scripts/fault.sh" "$run" start-server
