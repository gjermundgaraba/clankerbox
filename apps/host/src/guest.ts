import { defaultBuildTimeoutSeconds } from "@clankerbox/host-contract";
import type {
  BuildScript,
  OperationEnv,
  ScriptFailed,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Effect } from "effect";
import { Duration } from "effect";
import { Hex } from "effect/encoding";

import { runInGuest, runPrivate } from "./exec.ts";
import type { GuestError, GuestRuntime } from "./exec.ts";
import type { Target } from "./runtime.ts";

const preparationTimeout = Duration.seconds(60);

const guestPath =
  "PATH=$root/usr/local/sbin:$root/usr/local/bin:$root/usr/sbin:$root/usr/bin:$root/sbin:$root/bin";

const stateDir = "$root/var/lib/clankerbox";

const admin = "admin";

const baseScript = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  `[ "$(uname -s)" = Linux ] || exit 0`,
  "if ! command -v apt-get >/dev/null 2>&1; then",
  `  echo "clankerbox prepares a linux base with apt-get, and this image has none: build on a Debian or Ubuntu image"`,
  "  exit 1",
  "fi",
  "export DEBIAN_FRONTEND=noninteractive",
  `rm -rf "$root/var/lib/apt/lists/"*`,
  "apt-get -o Acquire::Retries=5 -o APT::Update::Error-Mode=any update",
  "apt-get -o Acquire::Retries=5 install -y --no-install-recommends sudo perl libnss-myhostname",
  `if ! grep -q "^${admin}:" "$root/etc/passwd"; then`,
  `  useradd -m -s /bin/bash -U "${admin}"`,
  "fi",
  `mkdir -p "$root/etc/sudoers.d"`,
  `printf '%s ALL=(ALL) NOPASSWD: ALL\\n' "${admin}" >"$root/etc/sudoers.d/clankerbox.new"`,
  `chmod 440 "$root/etc/sudoers.d/clankerbox.new"`,
  `mv -f "$root/etc/sudoers.d/clankerbox.new" "$root/etc/sudoers.d/clankerbox"`,
  "if command -v sshd >/dev/null 2>&1; then",
  `  mkdir -p "$root/etc/ssh/sshd_config.d"`,
  `  echo 'PermitRootLogin no' >"$root/etc/ssh/sshd_config.d/10-clankerbox.conf"`,
  "fi",
  "",
].join("\n");

const baseTimeout = Duration.minutes(10);

export const prepareBase = (
  runtime: GuestRuntime,
  machine: Target
): Effect.Effect<void, GuestError | ScriptFailed> =>
  runInGuest(
    runtime,
    machine,
    {
      argv: ["/bin/sh", "-c", baseScript, "clankerbox-base"],
    },
    baseTimeout
  );

export const runBuild = (
  runtime: GuestRuntime,
  machine: Target,
  step: "build" | "beforeSnapshot",
  command: BuildScript,
  env?: OperationEnv
) =>
  runPrivate(
    runtime,
    machine,
    step,
    { script: command.script, user: admin, env },
    command.timeoutSeconds ?? defaultBuildTimeoutSeconds
  );

export const identityScript = [
  "set -eu",
  "instance=$1",
  "id=$2",
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  `state=${stateDir}`,
  `mkdir -p -m 755 "$state"`,
  `printf '%s\\n' "$id" >"$state/machine-id.new"`,
  `mv "$state/machine-id.new" "$state/machine-id"`,
  `printf '%s\\n' "$instance" >"$state/instance.new"`,
  `mv "$state/instance.new" "$state/instance"`,
].join("\n");

export const rotateScript = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  `cat >"$root/dev/random"`,
  `if [ "$(uname -s)" = Linux ]; then`,
  "  if ! command -v perl >/dev/null 2>&1; then",
  `    echo "preparation needs perl, for RNDRESEEDCRNG" >&2`,
  "    exit 1",
  "  fi",
  `  perl -e 'open(my $f, "<", $ARGV[0]) or die "$ARGV[0]: $!\\n"; ioctl($f, 0x5207, 0) or die "RNDRESEEDCRNG: $!\\n"' "$root/dev/urandom"`,
  "fi",
  `if ls "$root"/etc/ssh/ssh_host_*_key >/dev/null 2>&1; then`,
  `  rm -f "$root"/etc/ssh/ssh_host_*`,
  `  ssh-keygen -q -t ed25519 -N '' -f "$root/etc/ssh/ssh_host_ed25519_key"`,
  "fi",
  `pid=$(cat "$root/run/sshd.pid" 2>/dev/null || true)`,
  `if [ -n "$pid" ] && [ "$(cat "$root/proc/$pid/comm" 2>/dev/null || true)" = sshd ]; then`,
  `  kill -HUP "$pid" || true`,
  "fi",
].join("\n");

const newIdentityScript = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  `if [ -e "$root/etc/clankerbox/new-identity" ]; then`,
  `  "$root/etc/clankerbox/new-identity" </dev/null`,
  "fi",
].join("\n");

export const startScript = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  `if [ -e "$root/etc/clankerbox/start" ]; then`,
  `  "$root/etc/clankerbox/start" </dev/null`,
  "fi",
].join("\n");

const seedBytes = 64;

export const rotate = (
  runtime: GuestRuntime,
  machine: Target
): Effect.Effect<void, GuestError | ScriptFailed> =>
  runInGuest(
    runtime,
    machine,
    {
      argv: ["/bin/sh", "-c", rotateScript, "clankerbox-rotate"],
      stdin: Hex.encode(
        globalThis.crypto.getRandomValues(new Uint8Array(seedBytes))
      ),
    },
    preparationTimeout
  );

export const newIdentity = (
  runtime: GuestRuntime,
  machine: Target
): Effect.Effect<void, GuestError | ScriptFailed> =>
  runInGuest(
    runtime,
    machine,
    {
      argv: ["/bin/sh", "-c", newIdentityScript, "clankerbox-new-identity"],
    },
    preparationTimeout
  );

export const prepare = (
  runtime: GuestRuntime,
  machine: Target
): Effect.Effect<void, GuestError | ScriptFailed> =>
  runInGuest(
    runtime,
    machine,
    { argv: ["/bin/sh", "-c", startScript, "clankerbox-start"] },
    preparationTimeout
  );
