#!/bin/bash
set -eu
umask 077
case "${1:-}" in
  a|b) ;;
  *) echo "Usage: bash prepare-mac.sh a | b"; exit 2 ;;
esac
[ "$#" -eq 1 ] && [ "$(uname -sm)" = "Darwin arm64" ] && [ "$(id -u)" -ne 0 ] ||
  { echo "Run on Apple Silicon in your ordinary Terminal, not under sudo."; exit 1; }

tools="$HOME/.cbx-1015-tools"
if [ ! -d "$tools" ]; then mkdir "$tools"; fi
cd "$tools"
fetch() {
  archive="$1.tar.gz"
  if [ ! -f "$archive" ]; then
    echo "Downloading $1 $2"
    curl --proto '=https' --proto-redir '=https' -fsSL "https://github.com/openai/$1/releases/download/$2/$archive" -o "$archive.part"
    mv "$archive.part" "$archive"
  fi
  printf '%s  %s\n' "$3" "$archive" | shasum -a 256 -c -
}

fetch tart 2.42.0 a95dda214b5f676298430d665a8174992e6b300dd20c653385b60481ae819ddf
tar -xzf tart.tar.gz tart.app
codesign --verify --strict tart.app
tart="$tools/tart.app/Contents/MacOS/tart"
[ "$("$tart" --version)" = 2.42.0 ] || { echo "Unexpected Tart version"; exit 1; }
echo "Tart 2.42.0 ready in ~/.cbx-1015-tools. No changes to your existing Tart."

missing=0
soft=/usr/local/bin/softnet
if [ -e "$soft" ] || [ -L "$soft" ]; then
  if [ -u "$soft" ] && [ "$(stat -Lf '%u' "$soft")" = 0 ] && "$soft" --version | grep -Eq '(^| v?)0\.25\.0(-[0-9a-f]{7,40})?$'; then
    echo "Softnet 0.25.0 ready."
  else
    echo "Existing /usr/local/bin/softnet is not setuid root 0.25.0. Stop here; don't replace it."
    exit 1
  fi
else
  fetch softnet 0.25.0 5a2e8ef779f0a2169b88d273ee806c0d64321ec7714c0dc99bf217523ae9b008
  tar -xzf softnet.tar.gz softnet
  printf '%s  softnet\n' 5c838134bb91af720d3575a9918e0bebe48a40bf37deaf0a5ec2219ba94b8534 | shasum -a 256 -c -
  echo 'Softnet is needed for VM networking. Only if you approve a system-wide setuid-root install, run:'
  if [ ! -d /usr/local/bin ]; then echo 'sudo mkdir -p /usr/local/bin'; fi
  echo 'sudo install -o root -g wheel -m 4755 "$HOME/.cbx-1015-tools/softnet" /usr/local/bin/softnet'
  missing=1
fi
if [ "$1" = b ]; then
  if ! command -v garage >/dev/null; then
    echo "For local storage on B only: brew install garage"
    missing=1
  elif ! garage --version | grep -Eq '(^| (cargo:)?v?)2\.6\.0([[:space:]]|$)'; then
    echo "Existing Garage is not 2.6.0. Stop here; don't replace it."
    exit 1
  else
    echo "Garage 2.6.0 ready."
  fi
fi
if ! command -v vp >/dev/null; then
  echo "Vite+ (vp) is missing. See https://viteplus.dev/guide/"
  missing=1
fi
if ! node -e 'const [major,minor,patch]=process.versions.node.split(".").map(Number);process.exit(process.arch==="arm64" && (major>26 || major===26 && (minor>13 || minor===13 && patch>=1))?0:1)' 2>/dev/null; then
  echo "Need native Node 26.13.1 or newer."
  missing=1
fi
if [ "$missing" = 1 ]; then
  echo "Resolve the items above, then rerun bash prepare-mac.sh $1 from the checkout."
  exit 1
fi
cd - >/dev/null
vp install && vp run build || exit 1
echo "READY $1 — $(git rev-parse --short HEAD). No image or guest started."
