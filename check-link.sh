#!/bin/bash
set -euo pipefail
if [ "$#" != 1 ] || ! [[ $1 =~ ^[A-Za-z0-9_.]+@[A-Za-z0-9][A-Za-z0-9.-]*$ ]]; then
  echo "On B: bash check-link.sh USER@HOST (A's account and address)" >&2
  exit 2
fi
link=(/usr/bin/ssh -T -F /dev/null -o Compression=no -o ForwardAgent=no
  -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no
  -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2 "$1")
clock() { node -p 'Date.now()'; }

echo "Measuring 256 MiB in each direction over private SSH. No files are transferred."
start=$(clock)
uploaded=$("${link[@]}" 'dd if=/dev/zero bs=1048576 count=256 2>/dev/null' </dev/null | wc -c)
up=$(( $(clock) - start ))
[ "$uploaded" -eq 268435456 ] || { echo "Incomplete A to B sample"; exit 1; }
start=$(clock)
downloaded=$(dd if=/dev/zero bs=1048576 count=256 2>/dev/null | "${link[@]}" 'wc -c')
down=$(( $(clock) - start ))
[ "$downloaded" -eq 268435456 ] || { echo "Incomplete B to A sample"; exit 1; }

awk -v up="$up" -v down="$down" 'BEGIN {
  bits=268435456*8
  printf "A to B: %.0f Mbps; B to A: %.0f Mbps\n",bits/up/1000,bits/down/1000
  printf "Example 77 GB upload + readback: %.1f min before storage, TLS and multipart overhead (60 min limit)\n",77000000000/268435456*(up+down)/60000
}'
df -Pk "$HOME" | awk 'END {printf "B available: %.1f GB (kit requires 300 GB)\n",$4*1024/1000000000}'
