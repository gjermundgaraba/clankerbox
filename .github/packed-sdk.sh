#!/usr/bin/env bash
set -euo pipefail

consumer=$(mktemp -d /tmp/clankerbox-sdk.XXXXXX)
trap 'rm -rf "$consumer"' EXIT
vp exec pnpm --filter ./packages/sdk pack --pack-destination "$consumer"
installed=$PWD/packages/sdk/node_modules
cd "$consumer"
sdk=node_modules/@gjermundgaraba/clankerbox-sdk
mkdir -p "$sdk"
tar -xzf ./*.tgz --strip-components=1 -C "$sdk"

jq -e '
  .name == "@gjermundgaraba/clankerbox-sdk" and
  .peerDependencies.effect and .peerDependencies["@gjermundgaraba/effect-actions"] and
  .peerDependencies["@effect/platform-node"] and
  .peerDependenciesMeta["@effect/platform-node"].optional == true and
  (.dependencies["@effect/platform-node"] | not)
' "$sdk/package.json"

link() {
  mkdir -p "node_modules/$(dirname "$1")"
  ln -s "$installed/$1" "node_modules/$1"
}

jq -r '
  .peerDependenciesMeta as $meta |
  (.dependencies + .peerDependencies) | keys[] | select($meta[.].optional != true)
' "$sdk/package.json" | while read -r name; do link "$name"; done

cat > check.mjs <<'JS'
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const builtins = new Set();
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url.startsWith("node:")) builtins.add(resolved.url);
    return resolved;
  },
});

const entry = process.argv[2];
await import("./" + entry);
if (entry === "root.mts") assert.deepEqual([...builtins], []);
else assert(builtins.has("node:http"));
JS

check() {
  node check.mjs "$1"
  "$installed/.bin/tsc" --strict --module NodeNext --noEmit "$@"
}

cat > root.mts <<'TS'
import { Client } from "@gjermundgaraba/clankerbox-sdk";
Client.layer({ socket: "/example.sock" });
TS
check root.mts

link @effect/platform-node
link @types/node
cat > node.mts <<'TS'
import { layer } from "@gjermundgaraba/clankerbox-sdk/node";
layer({ socket: "/example.sock" });
TS
check node.mts --types node
