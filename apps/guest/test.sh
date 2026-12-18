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

disk=$(mktemp -d)
trap 'rm -rf "$disk"' EXIT
cp "guests/$native" "$disk/guest"
cd "$disk"

export CLANKERBOX_ROOT="$disk"
mark=$(node -p 'crypto.randomUUID().replaceAll("-", "")')
node -e '
  const options = Buffer.from(JSON.stringify({argv: process.argv.slice(1)}))
  const size = Buffer.alloc(4)
  size.writeUInt32BE(options.length)
  process.stdout.write(Buffer.concat([size, options]))
' /bin/sh -c 'cat; printf "%s" "$1" >&2; exit 7' sh 'command error' > options

exchange() {
  printf '%b' "$1" > request
  if [[ $1 == *+ ]]; then
    cat options >> request
    printf '%b' '\0000payload\0377' >> request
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

printf '%s\n+%s 10\n' "$nonce" "$mark" | ./guest --end > reply
exchange "$nonce\n+" "$hello dev-1 AB\n" 143

printf 'AB\nforged\n' > instance
exchange "$nonce\n+" "$hello - -\n" 1
printf '%064d\n' 0 > instance
exchange "$nonce\n+" "$hello - -\n" 1
rm instance
exchange "$nonce\n+" "$hello - -\n" 1
