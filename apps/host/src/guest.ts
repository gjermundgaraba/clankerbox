import { Internal, loginUser } from "@gjermundgaraba/clankerbox-sdk";
import type {
  Executed,
  Setup,
  ScriptFailed,
} from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect } from "effect";
import { Hex } from "effect/encoding";

import { executed, limited, markName, ran, runInGuest } from "./exec.ts";
import type { Leaving } from "./exec.ts";
import { lastLines } from "./runtime.ts";
import type { Interface as Runtime, Target, RuntimeError } from "./runtime.ts";

const preparationTimeout = Duration.seconds(60);

const guestPath =
  "PATH=$root/usr/local/sbin:$root/usr/local/bin:$root/usr/sbin:$root/usr/bin:$root/sbin:$root/bin";

const stateDir = "$root/var/lib/clankerbox";

const addingMissingKeys = [
  `if [ "$#" -gt 0 ]; then`,
  "  (",
  `    ${guestPath}`,
  `    sudo -n -u "$login" -H sh -c 'umask 077 && mkdir -p "$HOME/.ssh" && for key do grep -qxF -e "$key" "$HOME/.ssh/authorized_keys" 2>/dev/null || printf "\\n%s\\n" "$key" >>"$HOME/.ssh/authorized_keys" || exit 1; done' clankerbox-keys "$@"`,
  "  ) || {",
  `    echo "couldn't install the authorized keys for $login: the machine's image, from its setup or its template, must have that user, and sudo"`,
  "    exit 1",
  "  }",
  "fi",
];

const sshdDropIn = "$root/etc/ssh/sshd_config.d/10-clankerbox.conf";

const baseScript = [
  "set -eu",
  "login=$1",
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
  "apt-get -o Acquire::Retries=5 install -y --no-install-recommends openssh-server sudo perl libnss-myhostname",
  `if ! grep -q "^$login:" "$root/etc/passwd"; then`,
  `  useradd -m -s /bin/bash -U "$login"`,
  "fi",
  `mkdir -p "$root/etc/sudoers.d" "$root/etc/ssh/sshd_config.d"`,
  `printf '%s ALL=(ALL) NOPASSWD: ALL\\n' "$login" >"$root/etc/sudoers.d/clankerbox.new"`,
  `chmod 440 "$root/etc/sudoers.d/clankerbox.new"`,
  `mv -f "$root/etc/sudoers.d/clankerbox.new" "$root/etc/sudoers.d/clankerbox"`,
  `echo 'PermitRootLogin no' >"${sshdDropIn}"`,
  "",
].join("\n");

const baseTimeout = Duration.minutes(10);

export const prepareBase = (
  runtime: Runtime,
  machine: Target
): Effect.Effect<void, RuntimeError | ScriptFailed> =>
  Effect.asVoid(
    runInGuest(
      runtime,
      "preparation",
      machine,
      {
        argv: ["/bin/sh", "-c", baseScript, "clankerbox-base", loginUser],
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
  `script=$(mktemp "$1/clankerbox-setup.XXXXXX")`,
  `trap "rm -f \\"$script\\"" EXIT`,
  `cat >"$script"`,
  `cd "$HOME"`,
  `IFS= read -r first <"$script" || true`,
  `case "$first" in`,
  `  "#!"*)`,
  "    shebang=${first#??}",
  `    shebang=\${shebang#"\${shebang%%[![:blank:]]*}"}`,
  "    interpreter=${shebang%%[[:blank:]]*}",
  `    argument=\${shebang#"$interpreter"}`,
  `    argument=\${argument#"\${argument%%[![:blank:]]*}"}`,
  `    argument=\${argument%"\${argument##*[![:blank:]]}"}`,
  `    if [ -z "$argument" ]; then set --; elif [ "$kernel" = Linux ]; then set -- "$argument"; else set -f; set -- $argument; set +f; fi`,
  `    "$interpreter" "$@" "$script" </dev/null`,
  "    ;;",
  `  *) /bin/sh "$script" </dev/null ;;`,
  "esac",
].join("\n");

const heldDir = [
  // Linux uses tmpfs for /dev/shm:
  // https://www.kernel.org/doc/html/latest/filesystems/tmpfs.html
  "kernel=$(uname -s)",
  `if [ "$kernel" = Linux ]; then held="$root/dev/shm"; else held="$root/var/tmp"; fi`,
];

const setupRunner = [
  "set -eu",
  "login=$1",
  "shift",
  "root=${CLANKERBOX_ROOT-}",
  ...addingMissingKeys,
  ...heldDir,
  `sudo -n -u "$login" -H env "${markName}=$${markName}" /bin/sh -c '${setupHeld}' clankerbox-setup "$held" "$kernel"`,
  ...addingMissingKeys,
].join("\n");

const unholdScript = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  ...heldDir,
  `rm -f "$held"/clankerbox-setup.*`,
].join("\n");

const unholdTimeout = Duration.seconds(10);

const unhold = (runtime: Runtime, machine: Target) =>
  runInGuest(
    runtime,
    "setup",
    machine,
    { argv: ["/bin/sh", "-c", unholdScript, "clankerbox-unhold"] },
    unholdTimeout
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        `couldn't remove ${machine.name}'s setup script after its setup ended early: ${error.message}`
      )
    )
  );

const keysRunner = [
  "set -eu",
  "login=$1",
  "shift",
  "root=${CLANKERBOX_ROOT-}",
  ...addingMissingKeys,
].join("\n");

const keyLines = (keys: string | undefined) =>
  keys?.split("\n").filter((line) => line.trim() !== "") ?? [];

const defaultSetupTimeoutSeconds = 600;

export const runSetup = (
  runtime: Runtime,
  machine: Target,
  setup: Setup,
  authorizedKeys: string | undefined
): Effect.Effect<void, RuntimeError | ScriptFailed> => {
  const timeout = Duration.seconds(
    setup.timeoutSeconds ?? defaultSetupTimeoutSeconds
  );

  return runInGuest(
    runtime,
    "setup",
    machine,
    {
      argv: [
        "/bin/sh",
        "-c",
        setupRunner,
        "clankerbox-setup",
        loginUser,
        ...keyLines(authorizedKeys),
      ],
      stdin: setup.script,
    },
    timeout
  ).pipe(
    Effect.onError(() => unhold(runtime, machine)),
    Effect.asVoid
  );
};

export const addMissingKeys = (
  runtime: Runtime,
  machine: Target,
  authorizedKeys: string
): Effect.Effect<void, RuntimeError | ScriptFailed> =>
  Effect.asVoid(
    runInGuest(
      runtime,
      "preparation",
      machine,
      {
        argv: [
          "/bin/sh",
          "-c",
          keysRunner,
          "clankerbox-keys",
          loginUser,
          ...keyLines(authorizedKeys),
        ],
      },
      preparationTimeout
    )
  );

const hostKeyMarker = "clankerbox-host-key: ";

export const identityScript = [
  "set -eu",
  "instance=$1",
  "id=$2",
  "kernel=$3",
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  `state=${stateDir}`,
  `if [ "$(cat "$state/instance" 2>/dev/null || true)" != "$instance" ]; then`,
  `  cat >"$root/dev/random"`,
  `  if [ "$kernel" = ownPerMachine ] && [ "$(uname -s)" = Linux ]; then`,
  "    if ! command -v perl >/dev/null 2>&1; then",
  `      echo "preparation needs perl, for RNDRESEEDCRNG" >&2`,
  "      exit 1",
  "    fi",
  `    perl -e 'open(my $f, "<", $ARGV[0]) or die "$ARGV[0]: $!\\n"; ioctl($f, 0x5207, 0) or die "RNDRESEEDCRNG: $!\\n"' "$root/dev/urandom"`,
  "  fi",
  `  if ls "$root"/etc/ssh/ssh_host_*_key >/dev/null 2>&1; then`,
  `    rm -f "$root"/etc/ssh/ssh_host_*`,
  `    ssh-keygen -q -t ed25519 -N '' -f "$root/etc/ssh/ssh_host_ed25519_key"`,
  "  fi",
  `  pid=$(cat "$root/run/sshd.pid" 2>/dev/null || true)`,
  `  if [ -n "$pid" ] && [ "$(cat "$root/proc/$pid/comm" 2>/dev/null || true)" = sshd ]; then`,
  `    kill -HUP "$pid" || true`,
  "  fi",
  `  mkdir -p "$state"`,
  `  printf '%s\\n' "$id" >"$state/machine-id.new"`,
  `  mv "$state/machine-id.new" "$state/machine-id"`,
  `  if [ -e "$root/etc/clankerbox/new-identity" ]; then`,
  `    "$root/etc/clankerbox/new-identity" </dev/null`,
  "  fi",
  `  printf '%s\\n' "$instance" >"$state/instance.new"`,
  `  mv "$state/instance.new" "$state/instance"`,
  "fi",
  "",
].join("\n");

export const startScript = [
  "set -eu",
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  `if [ -e "${sshdDropIn}" ] && [ -x "$root/usr/sbin/sshd" ]; then`,
  `  mkdir -p "$root/run/sshd"`,
  `  pid=$(cat "$root/run/sshd.pid" 2>/dev/null || true)`,
  `  if [ -z "$pid" ] || [ "$(cat "$root/proc/$pid/comm" 2>/dev/null || true)" != sshd ]; then`,
  `    "$root/usr/sbin/sshd"`,
  "  fi",
  "fi",
  `if [ -e "$root/etc/clankerbox/start" ]; then`,
  `  "$root/etc/clankerbox/start" </dev/null`,
  "fi",
  "for type in ed25519 ecdsa rsa; do",
  '  key="$root/etc/ssh/ssh_host_${type}_key.pub"',
  `  if [ -r "$key" ]; then`,
  `    printf '${hostKeyMarker}%s\\n' "$(cut -d ' ' -f 1,2 "$key")"`,
  "    break",
  "  fi",
  "done",
  "",
].join("\n");

const seedBytes = 64;

const hostKeyPattern = /^[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,3}$/u;

export const hostKeyIn = (output: string): string | undefined => {
  const line = output
    .split("\n")
    .findLast((candidate) => candidate.startsWith(hostKeyMarker))
    ?.slice(hostKeyMarker.length);

  return line !== undefined && hostKeyPattern.test(line) ? line : undefined;
};

export const identify = (
  runtime: Runtime,
  machine: Target
): Effect.Effect<void, RuntimeError | ScriptFailed> =>
  Effect.asVoid(
    runInGuest(
      runtime,
      "preparation",
      machine,
      {
        argv: [
          "/bin/sh",
          "-c",
          identityScript,
          "clankerbox-identity",
          machine.instance,
          machine.name,
          runtime.kernel,
        ],
        stdin: Hex.encode(
          globalThis.crypto.getRandomValues(new Uint8Array(seedBytes))
        ),
      },
      preparationTimeout
    )
  );

export const prepare = (
  runtime: Runtime,
  machine: Target
): Effect.Effect<string | undefined, RuntimeError | ScriptFailed> =>
  runInGuest(
    runtime,
    "preparation",
    machine,
    { argv: ["/bin/sh", "-c", startScript, "clankerbox-start"] },
    preparationTimeout
  ).pipe(Effect.map(hostKeyIn));

const flushScript = ["root=${CLANKERBOX_ROOT-}", guestPath, "sync"].join("\n");

const flushTimeout = Duration.minutes(1);

export const flush = (
  runtime: Runtime,
  machine: Target
): Effect.Effect<void, RuntimeError> =>
  Effect.flatMap(
    ran(
      runtime,
      {
        machine,
        argv: ["/bin/sh", "-c", flushScript, "clankerbox-flush"],
      },
      limited(flushTimeout)
    ),
    ({ ending, kept }) =>
      ending._tag === "exited" && ending.code === 0
        ? Effect.void
        : Effect.fail(
            new Internal({
              message: `couldn't write ${machine.name}'s files to its disk before its copy: sync ${ending._tag === "exited" ? `exited ${ending.code}` : `ran past ${Duration.format(flushTimeout)}`}: ${lastLines(kept.output)}`,
            })
          )
  );

const leaveScript = [
  "root=${CLANKERBOX_ROOT-}",
  guestPath,
  "hook=$root/etc/clankerbox/$1",
  `if [ -e "$hook" ] && [ "$(cat "${stateDir}/instance" 2>/dev/null || true)" = "$2" ]; then exec "$hook" </dev/null; fi`,
  "",
].join("\n");

export const leave = (
  runtime: Runtime,
  machine: Target,
  leaving: Leaving,
  timeoutSeconds: number
): Effect.Effect<Executed, RuntimeError> =>
  Effect.map(
    ran(
      runtime,
      {
        machine,
        argv: [
          "/bin/sh",
          "-c",
          leaveScript,
          "clankerbox-leave",
          leaving,
          machine.instance,
        ],
      },
      limited(Duration.seconds(timeoutSeconds))
    ),
    ({ ending, kept }) => executed(ending, kept)
  );
