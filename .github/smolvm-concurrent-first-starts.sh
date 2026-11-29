#!/usr/bin/env bash
# Over the smolvm install at $1, three rounds of six machines started at once from a prefix holding
# only the `.zst` templates: every start and an exec in each must succeed, and both templates must
# come out as `zstd -d --sparse` makes them, with no `.smolvm-template-*` file left.
set -euo pipefail

prefix=$1
image=mirror.gcr.io/library/ubuntu@sha256:f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7
data=/srv/cbx/concurrent
templates=(storage-template.ext4 overlay-template.ext4)

sudo mkdir -p "$data"

for t in "${templates[@]}"; do
  zstd -q -d --sparse "$prefix/$t.zst" -o "$RUNNER_TEMP/$t"
done

smolvm() {
  sudo env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    HOME="$data" SMOLVM_DATA_DIR="$data" SMOLVM_AGENT_ROOTFS="$prefix/.local/share/smolvm/agent-rootfs" \
    SMOLVM_RESTORE_TMPFS=0 SMOLVM_VM_USE_SCOPE=1 SMOLVM_OOM_VICTIM_ORDER=0 SMOLVM_USAGE=0 \
    SMOLVM_PUBLISH_ADDR=127.0.0.1 SMOLVM_EGRESS_FLOOR=strict NO_COLOR=1 "$prefix/smolvm" "$@"
}

for round in 1 2 3; do
  names=()
  for i in 1 2 3 4 5 6; do names+=("first-start-$round-$i"); done

  for t in "${templates[@]}"; do sudo rm -f "$prefix/$t"; done
  for i in "${!names[@]}"; do
    smolvm machine create --name "${names[$i]}" --image "$image" --cpus 1 --mem 1024 --storage 10 \
      -p "$((21090 + i)):22" >/dev/null
  done
  for t in "${templates[@]}"; do
    if sudo test -e "$prefix/$t"; then
      echo "::error::round $round: a create expanded $t, so no start expands it"
      exit 1
    fi
  done

  pids=()
  for name in "${names[@]}"; do
    smolvm machine start --name "$name" --branchable >"$RUNNER_TEMP/$name.log" 2>&1 &
    pids+=($!)
  done
  for i in "${!names[@]}"; do
    wait "${pids[$i]}" || { echo "::error::round $round: ${names[$i]} didn't start"; tail -20 "$RUNNER_TEMP/${names[$i]}.log"; exit 1; }
  done
  for name in "${names[@]}"; do
    smolvm machine exec --name "$name" -- /bin/true
  done

  for t in "${templates[@]}"; do
    sudo cmp -s "$prefix/$t" "$RUNNER_TEMP/$t" || { echo "::error::round $round: $t differs from zstd -d --sparse of its .zst"; exit 1; }
  done
  if [ -n "$(sudo find "$prefix" -maxdepth 1 -name '.smolvm-template-*')" ]; then
    echo "::error::round $round: a .smolvm-template-* file was left in $prefix"
    exit 1
  fi

  for name in "${names[@]}"; do smolvm machine delete --name "$name" -f >/dev/null; done
  echo "round $round: six concurrent first starts, both templates intact"
done
