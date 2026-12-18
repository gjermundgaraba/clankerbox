import { defaultSetupTimeoutSeconds } from "@clankerbox/host-contract";
import type { Setup, ScriptFailed } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect } from "effect";
import { Hex } from "effect/encoding";

import { markName, ran, runInGuest } from "./exec.ts";
import type { GuestError, GuestRuntime, Leaving } from "./exec.ts";
import type { Target } from "./runtime.ts";

const preparationTimeout = Duration.seconds(60);

const guestPath =
  "PATH=$root/usr/local/sbin:$root/usr/local/bin:$root/usr/sbin:$root/usr/bin:$root/sbin:$root/bin";

const stateDir = "$root/var/lib/clankerbox";

const setupUser = "admin";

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
  `if ! grep -q "^${setupUser}:" "$root/etc/passwd"; then`,
  `  useradd -m -s /bin/bash -U "${setupUser}"`,
  "fi",
  `mkdir -p "$root/etc/sudoers.d"`,
  `printf '%s ALL=(ALL) NOPASSWD: ALL\\n' "${setupUser}" >"$root/etc/sudoers.d/clankerbox.new"`,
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
  Effect.asVoid(
    runInGuest(
      runtime,
      "preparation",
      machine,
      {
        argv: ["/bin/sh", "-c", baseScript, "clankerbox-base"],
      },
      baseTimeout
    )
  );

// A guest's /dev/shm may be mounted noexec. Linux passes the rest of a `#!` line as one
// argument; macOS splits it on blanks:
// https://man7.org/linux/man-pages/man2/execve.2.html#DESCRIPTION
// https://github.com/apple-oss-distributions/xnu/blob/xnu-12377.61.12/bsd/kern/kern_exec.c#L6594-L6622
const setupHeld = [
  "set -eu",
  "kernel=$2",
  `cd "$HOME"`,
  `if [ "$kernel" = Linux ]; then`,
  `  script=$(mktemp "$1/clankerbox-setup.XXXXXX")`,
  `  trap "rm -f \\"$script\\"" EXIT`,
  `  cat >"$script"`,
  `  IFS= read -r first <"$script" || true`,
  "else",
  "  IFS= read -r first || true",
  "fi",
  `case "$first" in`,
  `  "#!"*)`,
  "    shebang=${first#??}",
  `    shebang=\${shebang#"\${shebang%%[![:blank:]]*}"}`,
  "    interpreter=${shebang%%[[:blank:]]*}",
  `    argument=\${shebang#"$interpreter"}`,
  `    argument=\${argument#"\${argument%%[![:blank:]]*}"}`,
  `    argument=\${argument%"\${argument##*[![:blank:]]}"}`,
  `    if [ -z "$argument" ]; then set --; elif [ "$kernel" = Linux ]; then set -- "$argument"; else set -f; set -- $argument; set +f; fi`,
  "    ;;",
  `  *) interpreter=/bin/sh; set -- ;;`,
  "esac",
  `if [ "$kernel" = Linux ]; then`,
  `  "$interpreter" "$@" "$script" </dev/null`,
  "else",
  `  { printf "%s\\n" "$first"; cat; } | "$interpreter" "$@" /dev/fd/3 3<&0 </dev/null`,
  "fi",
].join("\n");

const heldDir = [
  // Linux uses tmpfs for /dev/shm:
  // https://www.kernel.org/doc/html/latest/filesystems/tmpfs.html
  "kernel=$(uname -s)",
  `held="$root/dev/shm"`,
];

const setupRunner = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  ...heldDir,
  `sudo -n -u "${setupUser}" -H env "${markName}=$${markName}" /bin/sh -c '${setupHeld}' clankerbox-setup "$held" "$kernel"`,
].join("\n");

const unholdScript = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  ...heldDir,
  `[ "$kernel" = Linux ] || exit 0`,
  `rm -f "$held"/clankerbox-setup.*`,
].join("\n");

const unholdTimeout = Duration.seconds(10);

const unhold = (runtime: GuestRuntime, machine: Target) =>
  runInGuest(
    runtime,
    "setup",
    machine,
    { argv: ["/bin/sh", "-c", unholdScript, "clankerbox-unhold"] },
    unholdTimeout
  ).pipe(
    Effect.catch(() =>
      Effect.logWarning(
        `couldn't remove ${machine.name}'s setup script after its setup ended early`
      )
    )
  );

export const runSetup = (
  runtime: GuestRuntime,
  machine: Target,
  setup: Setup
): Effect.Effect<void, GuestError | ScriptFailed> => {
  const timeout = Duration.seconds(
    setup.timeoutSeconds ?? defaultSetupTimeoutSeconds
  );

  return runInGuest(
    runtime,
    "setup",
    machine,
    {
      argv: ["/bin/sh", "-c", setupRunner, "clankerbox-setup"],
      stdin: setup.script,
    },
    timeout,
    unhold(runtime, machine)
  ).pipe(Effect.asVoid);
};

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
  `printf '%s\\n' "$1" >"${stateDir}/initialized"`,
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
  Effect.asVoid(
    runInGuest(
      runtime,
      "preparation",
      machine,
      {
        argv: ["/bin/sh", "-c", rotateScript, "clankerbox-rotate"],
        stdin: Hex.encode(
          globalThis.crypto.getRandomValues(new Uint8Array(seedBytes))
        ),
      },
      preparationTimeout
    )
  );

export const newIdentity = (
  runtime: GuestRuntime,
  machine: Target
): Effect.Effect<void, GuestError | ScriptFailed> =>
  Effect.asVoid(
    runInGuest(
      runtime,
      "preparation",
      machine,
      {
        argv: [
          "/bin/sh",
          "-c",
          newIdentityScript,
          "clankerbox-new-identity",
          machine.instance,
        ],
      },
      preparationTimeout
    )
  );

export const prepare = (
  runtime: GuestRuntime,
  machine: Target
): Effect.Effect<void, GuestError | ScriptFailed> =>
  runInGuest(
    runtime,
    "preparation",
    machine,
    { argv: ["/bin/sh", "-c", startScript, "clankerbox-start"] },
    preparationTimeout
  ).pipe(Effect.asVoid);

const leaveScript = [
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  "hook=$root/etc/clankerbox/$1",
  `if [ -e "$hook" ] && [ "$(cat "${stateDir}/initialized" 2>/dev/null || true)" = "$2" ]; then`,
  `  "$hook" </dev/null || exit`,
  "fi",
  "",
].join("\n");

export const leave = (
  runtime: GuestRuntime,
  machine: Target,
  leaving: Leaving,
  timeoutSeconds: number
) =>
  ran(
    runtime,
    machine,
    {
      argv: [
        "/bin/sh",
        "-c",
        leaveScript,
        "clankerbox-leave",
        leaving,
        machine.instance,
      ],
    },
    Duration.seconds(timeoutSeconds)
  );
