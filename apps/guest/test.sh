#!/usr/bin/env bash
set -euo pipefail
cd "${1:-$(dirname "$0")/../host}"

native=$(node -p 'process.platform + "-" + process.arch')
version=$(node -p 'require("./package.json").version')
for guest in linux-x64 linux-arm64 "$native"; do
  for file in "guests/$guest" "guests/$guest-clankermux"; do
    shasum -a 256 "$file" | cut -d ' ' -f 1 | cmp - "$file.sha256"
  done
done
"guests/$native-clankermux" --version

disk=$(mktemp -d /tmp/cbx.XXXXXXXX)
cleanup() {
  if [[ -f "$disk/pid" ]]; then
    kill "$(<"$disk/pid")" 2>/dev/null || true
  fi
  rm -rf "$disk"
}
trap cleanup EXIT
cp "guests/$native" "$disk/guest"
cp "guests/$native-clankermux" "$disk/mux"
cd "$disk"

export CLANKERBOX_ROOT="$disk"
mark=$(node -p 'crypto.randomUUID().replaceAll("-", "")')
node -e '
  const options = Buffer.from(JSON.stringify({argv: process.argv.slice(1)}))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(options.length)
  process.stdout.write(Buffer.concat([size, options]))
' /bin/sh -c 'cat; printf "%s" "$1" >&2; exit 7' sh 'command error' > options

printf '%b' '\0000payload\0377' >> options

exchange() {
  printf '%b' "$1" > request
  if [[ $1 == *+ ]]; then
    cat options >> request
  fi
  local status=0
  ./guest --run "CLANKERBOX_EXEC=$mark" < request > reply 2> diagnostics || status=$?
  printf '%b' "$2" | cmp - reply
  test "$status" = "$3"
}

nonce=0123456789abcdef0123456789abcdef
hello="CBX1 $nonce $version"
printf 'dev-1\n' > machine-id
printf 'AB\n' > instance
exchange "$nonce\n+" "$hello dev-1 AB\n\0000payload\0377command error" 7
exchange "$nonce\n-" "$hello dev-1 AB\n" 1
exchange "$nonce\n" "$hello dev-1 AB\n" 1
exchange "$nonce!\n+" "" 1
exchange "X${nonce:1}\n+" "" 1

mkdir -p var/lib/clankerbox
cat > var/lib/clankerbox/clankermux <<'SH'
#!/bin/sh
set -eu
test -z "${TOKEN+x}${CLANKERBOX_EXEC+x}${CLANKERBOX_ROOT+x}"
disk=${0%/var/lib/clankerbox/clankermux}
echo $$ > "$disk/pid"
exec "$disk/mux" "$@"
SH
chmod +x var/lib/clankerbox/clankermux
for hook in initialize ready start; do
  node - "$hook" > options <<'JS'
const { username, uid } = require("node:os").userInfo()
const startup = process.argv[2]
const options = Buffer.from(JSON.stringify({
  startup, user: username, env: { TOKEN: "private", PATH: "/missing" },
  argv: ["/bin/sh", "-ec", [
    'test "$TOKEN:$PATH" = private:/missing',
    'test "$CLANKERMUX_SOCKET" = "$1"',
    startup === "start" ? 'test -S "$1"' : 'test ! -e "$1"'
  ].join("\n"), "sh", process.env.CLANKERBOX_ROOT + "/var/lib/clankerbox/terminals-" + uid + "/s"]
}))
const size = Buffer.alloc(4)
size.writeUInt32BE(options.length)
process.stdout.write(Buffer.concat([size, options]))
JS
  exchange "$nonce\n+" "$hello dev-1 AB\n" 0
done

cat > interpret <<'SH'
#!/bin/sh
set -eu
while [ "$#" -gt 1 ]; do
  printf '%s|' "$1"
  shift
done
case "$1" in
  /proc/self/fd/*) test -f "$1" && test ! -x "$1" || exit 1 ;;
  /dev/fd/*) test ! -f "$1" ;;
  *) exit 1 ;;
esac
exec /bin/sh "$1"
SH
chmod +x interpret
node - > options <<'JS'
const { username, homedir } = require("node:os").userInfo()
const script = Buffer.from([
  "#!" + process.cwd() + "/interpret  -e  two words ",
  "#" + "x".repeat(256 * 1024),
  'test . -ef "$actual" && test "$HOME:$PATH:$script" = "not-home:/missing:supplied" || exit 1',
  'printf "done"',
  'exit 9',
  ''
].join("\n"))
const options = Buffer.from(JSON.stringify({
  argv: [], user: username, scriptBytes: script.length,
  env: {HOME: "not-home", PATH: "/missing", script: "supplied", actual: homedir}
}))
const size = Buffer.alloc(4)
size.writeUInt32BE(options.length)
process.stdout.write(Buffer.concat([size, options, script]))
JS
if [[ $native == darwin-* ]]; then
  args='-e|two|words|'
else
  args='-e  two words|'
fi
exchange "$nonce\n+" "$hello dev-1 AB\n${args}done" 9
node -e 'const fs = require("node:fs"); fs.truncateSync("options", fs.statSync("options").size - 1)'
exchange "$nonce\n+" "$hello dev-1 AB\n" 1
printf '\n' >> options

printf '%s\n+%s 10\n' "$nonce" "$mark" | ./guest --end > reply
exchange "$nonce\n+" "$hello dev-1 AB\n" 143

printf 'AB\nforged\n' > instance
exchange "$nonce\n+" "$hello - -\n" 1
printf '%064d\n' 0 > instance
exchange "$nonce\n+" "$hello - -\n" 1
rm instance
exchange "$nonce\n+" "$hello - -\n" 1
