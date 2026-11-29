---
name: bump-smolvm
description: Move clankerbox's tested smolvm release to a new upstream release, re-checking every smolvm claim the host relies on.
disable-model-invocation: true
---

# Bump smolvm

clankerbox runs upstream smolvm, unmodified, any release at or above a floor,
checked at one tested release, which the operator installs into a versioned
prefix. A bump re-checks the claims below
against smolvm's source at the target release, not just the tests: the host's
code embodies each one. Fix what broke, report optional opportunities
separately, and don't deploy, change production hosts, or commit unless asked.

## Source and scope

- **Pinned in this repo:** `minimumVersion` in
  `apps/host/src/platform/smolvm/smolvm.ts` is a floor: startup refuses a
  `smolvm --version` that isn't a `major.minor.patch` at or above it.
  `requirements.test.ts` fails until README states it. `pin` (`smolvm
  <version> <platform>-<arch>`) names the release the host's smolvm reports,
  and is recorded on every machine and checkpoint. The floor is 1.37.7, the
  tested release, as the code takes the not-found text of 1.37.0, the
  templates' unshared expansion of 1.37.0 and live vCPUs on Linux aarch64 of
  1.37.2 (each claim below), and only 1.37.7's source was read. The
  tested release appears in README (the install snippet, the
  `runtime.smolvm.prefix` example), Notation below and the permalinks: `git grep -n '<old version>'`
  finds every place. README pins the `ubuntu` base by digest.
- **Target:** the latest stable published `smol-machines/smolvm` release (its
  release metadata, such as `gh release view --repo smol-machines/smolvm`),
  unless the user names one. Not upstream main, an installed binary or a cached
  HEAD. Record old and new tags and commits; if already current, say so.
- **Source:** a read-only cache at `~/.cache/checkouts/github.com/smol-machines/smolvm`.
  Fetch missing tags; read with `git show <tag>:<path>` and
  `git diff <old>..<new>`. Never edit, reset or switch it.
- **Notation:** a citation is a path in smolvm's source at the tested release,
  1.37.7, and the identifier beside it (a function, constant, environment
  variable or message) finds the code: `git grep -n <identifier> <tag> --
  <path>`. Code comments cite a permalink at the tested release, as
  `// https://github.com/smol-machines/smolvm/blob/v1.37.7/<path>#L<line>`:
  `git grep -n 'github.com/smol-machines/smolvm/blob/'`.
- Read the release notes and the full changed-file list between the tags first,
  then each claim's file. A changelog or a clean build is not evidence.

## Claims to re-check

Each: what smolvm does at the tested release, where, and what of ours depends
on it ("Ours:"). A claim with no "Ours:" doesn't belong here, and neither does
release history: the bump's report and this file's log hold that. A claim that
no longer holds needs a code change and a regression test; one that holds stays
as it is.

**The environment**

- Every smolvm call, and so every VM, runs with one environment
  (`environment` in `smolvm.ts`): a fixed `PATH` (`searchPath`), `HOME` and
  `SMOLVM_DATA_DIR` at `<stateDir>/smolvm` (one inventory per host),
  `SMOLVM_AGENT_ROOTFS` in the prefix, `SMOLVM_PUBLISH_ADDR` at the host's
  `listen.address`, `SMOLVM_EGRESS_FLOOR=strict`, `SMOLVM_RESTORE_TMPFS=0`
  (otherwise every root restore leaves `/dev/shm/smolvm-restore`),
  `SMOLVM_VM_USE_SCOPE=1`, `SMOLVM_OOM_VICTIM_ORDER=0`, `SMOLVM_USAGE=0` and
  `NO_COLOR=1`; never `SMOLVM_BOOT_BINARY` or `SMOLVM_MACHINE_NAME` (the
  default of every `--name`, `ENV_SMOLVM_MACHINE_NAME`, src/data/consts.rs).
  The claims below give each variable's reason; re-check the set as a whole,
  and any variable the target adds. `SMOLVM_CHECKPOINT_STORE_RETENTION`,
  `_MAX_BYTES`, `_MAX_AGE_SECS` and `_GRACE_SECS` are read only by `serve`'s
  retention (`start_background`, src/checkpoint_retention.rs), so none is set.
  Of the other variables smolvm reads, smolvm sets `SMOLVM_BOOT_CONFIG_SHA256`,
  `SMOLVM_BOOT_STARTUP_PARENT`, `SMOLVM_INHERITED_OPERATION_LOCKS` and
  `SMOLVM_SSH_STARTUP_*` for its own children, the guest reads
  `SMOLVM_AUTO_PORTS` and `SMOLVM_NETWORK_MTU`, and only `serve`
  (`SMOLVM_MEMORY_PRESSURE_SLICE_PCT`, `SMOLVM_SLICE_RECLAIM_STEP_MIB`) and
  `smolvm engine` (`SMOLVM_ENGINE_*`) read the rest, so none is set.

**Install and prefix**

- The installer is `install.sh --version V --prefix DIR --no-modify-path`. It
  aborts non-interactively for a prefix outside `$HOME` (`install_smolvm`,
  scripts/install.sh), always links `$BIN_DIR/smolvm`, with
  `BIN_DIR="${HOME}/.local/bin"`, edits shell rc files without
  `--no-modify-path` (`modify_path`), and puts the agent rootfs in
  `${XDG_DATA_HOME:-$HOME/.local/share}/smolvm/agent-rootfs` (`data_dir` in
  `install_smolvm`). As root without `--prefix` it installs system-wide
  instead (`/opt/smolvm`, a `/usr/local/bin` link, no rc edits; `main`).
  It extracts with `tar --no-same-owner`, so a root install's prefix is
  root's. It aborts when the release's `checksums.sha256` is missing or holds
  no single line for the archive ("aborting for security", "needs exactly
  one entry for"), and runs `<prefix>/smolvm engine --help` once on an
  install with `--prefix`. Ours: README's install command runs it with `HOME=<prefix>` and
  `--prefix`, so everything lands in the prefix.
- With `SMOLVM_DATA_DIR` set, smolvm sets `HOME` to the data dir and strips
  `XDG_*` (`apply_system_data_root`, src/process.rs, called first in
  src/main.rs), so it can't find the agent rootfs on its own: it copies an
  installed rootfs into the data root only when `SMOLVM_AGENT_ROOTFS` is unset
  (`installed_agent_rootfs`, `sync_agent_rootfs`), and with `HOME` at the data
  dir it finds none. `--state-dir` only sets `SMOLVM_DATA_DIR` from argv,
  scanning up to the first `--` (`state_dir_from_args`, src/main.rs). Ours:
  `environment()` sets
  `SMOLVM_AGENT_ROOTFS=<prefix>/.local/share/smolvm/agent-rootfs` and `HOME`
  at the data dir; no argument before an exec's `--` is user text.
  `SMOLVM_AGENT_ROOTFS` is read per process (`default_rootfs_path`,
  src/agent/manager.rs). The wrapper script finds its libraries from the
  prefix (`LD_LIBRARY_PATH=<prefix>/lib`, scripts/smolvm-wrapper.sh).
- The disk templates are expanded on first use, with no lock, each through a
  fresh `.smolvm-template-*` file beside it, made 0644 and published with
  `persist_noclobber`, a race it loses counting as done, and a template
  already there is used as it is (`expand_template`, `materialize_template`,
  crates/smolvm-pack/src/assets.rs). A plain file is taken before a `.zst` in
  any root (`resolve_template`), and one that fails to expand only warns, so
  the disk is then made without it. Linux releases ship both templates as
  `.zst` alone, and `overlay-default.ext4.zst`, the default overlay's sibling,
  only on macOS (scripts/build-dist.sh); `install.sh` measures a `.zst` by its
  frame header, needing no `zstd`. Ours: `templates` in `smolvm.ts`, whose
  startup refuses a prefix that holds a template in neither form; README's
  install expands nothing. On 1.34.1, whose expansion went through one fixed
  `<dest>.partial`, six concurrent first starts destroyed both templates every
  time, and pre-expanding with `zstd -d --sparse` was byte-identical and
  clean. On 1.37.7, measured on GitHub's ubuntu-24.04 runner under its nested
  KVM, as root with the host's `environment`: three rounds of six machines
  created from `ubuntu`, then started `--branchable` at once, with neither
  plain template in the prefix after the creates. All 18 starts and an exec in
  each succeeded, both templates came out byte-identical to a `zstd -d
  --sparse` of their `.zst`, and no `.smolvm-template-*` file was left
  ([run 46301223396](https://github.com/gjermundgaraba/clankerbox/actions/runs/46301223396)).
  At a bump, measure it again so, and pre-expand at install if it fails.
- Templates are looked up in registered roots (`TEMPLATE_ROOTS`, registered
  only by an embedder's `set_bundle`, src/embedded/bundle.rs), then
  `$SMOLVM_DATA_DIR/.smolvm`, silently (a bogus one booted with exit 0), then
  beside the binary; `$HOME/.smolvm` alone is ignored
  (`find_existing_template`, crates/smolvm-pack/src/assets.rs). Ours: the CLI
  registers no root and nothing writes the data dir's, so the prefix's are
  found.
- Machines depend on their prefix: default-size disks and overlays are qcow2
  files backed on the prefix's templates by absolute path, a seeded image
  machine's disk of 20 GiB or more is a qcow2 over its seed, itself backed on
  the template, and running VMs read its agent rootfs. A smaller seeded disk is
  a raw clone of its seed (`clone_raw`, src/image_seed.rs: a reflink, else a
  hole-skipping copy). Ours: an old prefix stays until its last machine is
  deleted.
- Disk sizing: below the template, a sparse copy truncated to size, with host
  `resize2fs -f` only when the template's filesystem is larger than the
  request (`copy_disk_from_template`, src/disk_utils.rs); the template holds a
  512 MiB ext4 in a 20 GiB file (scripts/build-dist.sh). At the default, a
  qcow2 backed on the template (`open_or_overlay_at`, src/storage.rs). Above
  it, a seeded image machine gets a qcow2 over its seed, grown
  (`attach_seed_disk`, src/image_seed.rs); otherwise a sparse copy and a
  guest-side resize at boot. A disk grown while its machine was stopped is
  grown mounted at the next boot, and a disk that holds an ext4 filesystem is
  never formatted, whatever makes it unmountable (`Ext4Growth`,
  `grow_mounted_ext4`, `format_blank_ext4`, crates/smolvm-agent/src/main.rs).
  Workload writes land on the storage disk (`/dev/vda`). Ours: `diskGib` is `--storage`, the overlay keeps its default,
  `searchPath` keeps the sbin directories for smolvm's host tools.
- The host-side image seed is built for every `--storage` but 0 on a fresh
  image machine (`seedable_image`, src/image_seed.rs): 20 or more, or none,
  share the default seed; a smaller size gets a raw seed of its own
  (`small_seed_gb`, `storage-gib:N` in `seed_key`). The seed key includes the
  template file's identity, so a new prefix builds new seeds. The seed
  builder's scope names are fixed (`build_seed`). Ours: a new prefix pulls
  once per distinct `diskGib` below 20, and once for the rest.
- The registry parser accepts a tag plus a digest and drops the tag
  (`Reference::parse`, src/registry.rs). smolvm's own `docker.io` mirror
  setting rewrites the reference before the pull, and the guest caches the
  image under the original one (`cache_as` in the pull, `get_mirror`,
  `rewrite_image_registry`, src/agent/client.rs). Neither was tried live. The
  seed key hashes the reference as written, so `x:tag@d` and `x@d` seed
  separately, and the digest it resolves to at the registry at every first
  start, cached only under `--seed-digest-ttl` (`resolved_digest`,
  `seed_key`, src/image_seed.rs), so a moved tag gets a new seed. Seeds no disk
  backs onto are evicted least recently used once the cache passes 20 GiB,
  checked after each new seed (`prune`, `DEFAULT_MAX_BYTES`,
  `SMOLVM_IMAGE_SEED_MAX_BYTES`). Bases go through `mirror.gcr.io`, a
  pull-through cache of Docker Hub, to avoid Docker Hub's anonymous pull
  limit. Ours: bases name `mirror.gcr.io` directly, by digest
  (README); a
  create from an image reference boots what its tag names then, with no
  `--seed-digest-ttl`.

**Names and paths**

- A VM name is at most 128 characters, starts with a letter or digit, uses only
  `[A-Za-z0-9_-]`, has no `--` and no trailing `-` (`validate_vm_name`,
  src/data/mod.rs); the scope name `smolvm-vm-<name>.scope` adds nothing
  stricter (`scope_name`, src/systemd_scope.rs). Ours: the contract's `Name`
  rule and `packages/sdk/tests/ids.test.ts`; `nativeName` and `scopeName` in
  `smolvm.ts`.
- smolvm deletes a VM whose name begins `image-seed-` once it is 30 minutes
  old or the process whose PID its name ends with has gone, at its next seed
  build (`reap_stale_builders`, `builder_owner_gone`, src/image_seed.rs), and
  one whose name begins `init-bake-` once it is 30 minutes old, at its next
  init bake (`gc_stale_bake_machines`, src/cli/machine.rs). It names a seed
  build `image-seed-<16 hex of its key>-<pid>` (`builder_name`), and a SIGINT
  or SIGTERM to a CLI start during its seed build deletes the builder before
  the CLI exits (`interruptible`). Ours: `builderPrefixes`, which a make
  refuses, and `seedBuilder` in `smolvm.ts`, which `heldMib` counts until
  smolvm deletes it; a host removes none itself, as it ends its calls with
  SIGTERM. A
  base's `base_` begins no machine's native name, as the `Name` rule allows no
  `_`.
- A machine's sockets live under `<data root>/.cache/smolvm/vms/<16 hex>/`, so
  the control socket's path depends only on the data root (`vm_data_dir`,
  src/agent/manager.rs; `control_socket_path`, src/agent/fork.rs), and no
  other socket there is longer on virtio-net: only a machine without it gets
  the longer `port-forward.sock`, checked, and left out when too long
  (`PORT_FORWARD_SOCKET`, src/network/port_forward.rs; `launch_agent_vm`,
  src/agent/launcher.rs), and only a machine with credential bindings serves
  the longer, unchecked `credentials.sock` (`CREDENTIALS_SOCKET`,
  `start_interceptor`, src/credentials.rs); `--auto-ports` adds
  `auto-ports.sock` and `port-forward.sock` on any backend. Linux allows 107
  bytes, and smolvm reaches a socket whose path is longer through a short
  alias directory under `/tmp` (`check_socket_path_len`,
  src/agent/launcher_dynamic.rs; `SocketPath::new` in libkrun's
  `krun-socket`, which Cargo.toml pins), but for the readiness socket, which
  it binds as it is and does without when that fails (`bind_ready_listener`,
  src/agent/manager.rs). Ours: `controlSocket` and `socketPathMax`; the state
  dir is at most 52 bytes, so every socket is bound where it lies.

**Lifecycle and state** (smolvm's exit codes are trusted; only a stop is polled around, a failed one and one that leaves its VMM held)

- `machine start` returns once the agent is ready and kills the child on
  failure with SIGKILL, keeping its PID file when it won't go ("VMM is still
  alive"; `finalize_launch`, `abort_failed_launch`, src/agent/manager.rs), then
  stops the scope that launch made (`release_failed_launch_scope`). Its boot
  helper claims a startup ticket from the inventory before it opens a disk,
  and refuses a boot whose CLI ended before that ("startup controller exited
  before boot admission"; `admit_vm_boot`, src/db/launch_admission.rs, called
  from src/internal_boot.rs). The ready wait fails after 30 s
  without boot progress (the console log growing, or a VMM thread in disk
  wait) or at 180 s (`AGENT_READY_TIMEOUT`, `AGENT_READY_MAX`,
  `BootProgress`). Ours: no bound on start, create or restore.
- `machine start` resolves the state with an agent ping first (`resolve_state`,
  src/agent/state_probe.rs): `running` returns at once, `unreachable` (VMM
  alive, agent silent) has its VMM killed and its record cleared, then starts
  afresh (`cli_recover_if_unreachable` in `start_vm_named_with_db`,
  src/cli/vm_common.rs), and `frozen`, `paused` and `pausing` are refused. It
  first refuses a stopped machine whose last process the kernel still holds
  ("the previous run of this machine was stopped, but process N is still
  present after SIGKILL"; `refuse_start_while_held`,
  src/agent/state_probe.rs; `start_refusal`, src/process.rs). Ours:
  `start` reads `machine status` first, leaves `running` as it is, refuses
  `frozen` before anything native and otherwise runs `machine start`, so
  smolvm refuses a machine something else paused. `copyable` takes `running` and any state
  without a live VMM, so an unreachable source is refused, and the RAM budget counts `unreachable` as
  running. The ping's socket waits 3 s to read and 3 s to write, and a
  connect the agent's full accept queue hangs up is tried 5 times in all,
  750 ms apart in sum (`connect_for_state_probe`,
  `STATE_PROBE_CONNECT_ATTEMPTS`, src/agent/client.rs), so `machine status`
  reads an unreachable machine within the host's 8 s `machineReadWait`.
- `stop` returns after the process is dead, or held by the kernel past its
  SIGKILL (below). It needs the guest's shutdown ack;
  it hard-kills an unreachable VM or an orphaned VMM
  (`cli_recover_if_unreachable`, `kill_orphaned_boot_process`,
  src/cli/vm_common.rs); a VM that exits after a failed ack counts as stopped.
  A reachable guest that doesn't ack and doesn't exit is left alive and `stop`
  fails with "left the VM alive for retry" (`stop_vm_process`,
  src/agent/manager.rs); smolvm never signals it. The guest's shutdown first
  stops the image's workload, its stop signal (SIGTERM) then SIGKILL after its
  stop timeout, 10 s by default (`workload::stop_all`,
  crates/smolvm-agent/src/main.rs; `DEFAULT_STOP_TIMEOUT_SECS`,
  crates/smolvm-protocol/src/lib.rs); `machine exec` sessions are never
  registered as workloads. Ours: stop returns that error rather than force
  it; delete's path; setup and `start` scripts' daemons are not signalled.
- After the guest's ack, or with no handshake for a paused guest, `stop`'s
  kill gives the VMM 15 s after SIGTERM to flush its disk images and 3 s
  after SIGKILL (`VM_EXIT_FLUSH_TIMEOUT`, `stop_vm_process`,
  src/agent/manager.rs; `VM_SIGKILL_TIMEOUT`, src/process.rs). A process
  still there then, with SIGKILL pending or its main thread gone and others
  left (`held_after_kill`, src/process.rs), ends the stop with exit 0 and a
  warning on stderr, "machine 'X' is stopped, but process N is still present
  after SIGKILL: …", and the record reads `stopped` and keeps that PID, as
  `pid` in `machine status --json`, until a start finds it gone
  (`mark_process_stopped`, src/config.rs; `stop_persisted`,
  src/agent/manager.rs). A large VM still freeing its RAM may read so, which
  source alone can't settle: one of 48 GiB exited 7 s after its stop's SIGKILL
  wait ran out, measured when the SIGTERM wait was 2 s. Otherwise it
  fails with "still alive after stop attempts", after "orphan process still
  alive, preserving PID/socket files" when a fresh CLI found the VM only
  through its PID file (`stop_owned`). After such a failure the
  record keeps `running` and the dead PID (`stop_vm_named_with_timeout`,
  src/cli/vm_common.rs), and `machine status` reads it `stopped` once the PID
  is gone (`resolve_state`); until then it reads `unreachable`, as the PID
  is alive and the killed guest's agent silent. A failure that leaves the
  VM up mostly reads otherwise. A guest left alive for retry answered the
  stop's own 3 s probe first, as an unreachable machine is killed instead
  (`cli_recover_if_unreachable`), and the agent answers pings outside its
  work slots (`needs_work_slot`, crates/smolvm-agent/src/main.rs), so it
  usually reads `running`; one whose agent goes silent right after reads
  `unreachable`. The guest's shutdown never powers it off. A refused stop
  reads `paused` or `frozen`. Ours: after a failed `machine stop`, stop
  reads `machine status` every 500 ms while it reads `unreachable`, for at
  most `exitWait`, 30 s; it succeeds once it reads `stopped` or the machine
  is gone, and otherwise fails with smolvm's output, adding a failed read's.
  After one that succeeds, stop reads `machine status` once, and while it
  reads `stopped` with a `pid` waits every 500 ms for that process to end
  (`released`, over `Facts.ended`), for at most `exitWait`, failing with
  smolvm's warning past it, so a stop still returns after the VMM is gone.
- `machine stop` takes `--name` and `-t/--timeout`, the workload's stop
  timeout, 0 to 300 (`parse_stop_timeout_arg`), and `-f/--force`, which
  powers the VM off without the guest's sync (`force_stop_vm_named`,
  `power_off_persisted`), with `--pid` to name the process it may kill.
  `machine delete -f` skips the prompt, which a delete without it shows before
  any stop and refuses without a terminal, and deletes a machine whose process
  the kernel holds, leaving that process (`held_process_delete_gate`,
  src/deletion.rs); its stop gives the workload no time and, without the
  guest's ack, stops it without the guest (`stop_for_deletion`,
  src/agent/manager.rs) (`StopCmd`, `DeleteCmd`, src/cli/machine.rs). `exec`
  refuses a stopped machine. `delete` removes the record only after the
  process is dead or held and storage removed, and a delete cut short makes
  the name refuse every use but another delete ("machine deletion is
  incomplete"; src/db/deletion_intent.rs). A `machine stop` of an unknown name
  says "vm not found" and leaves only `vms/.<name>.fork-operation.lock`. Ours: stop reads `machine status` first and stops only one
  with a live VMM (`alive`), its workload given its stop timeout, so a
  `paused` machine is left as it is; delete reads it first
  too, stops with `--timeout 0` (the guest still syncs and acks), kills a
  still-loaded scope with SIGKILL (the signal smolvm's own `kill_scope` sends,
  src/systemd_scope.rs), then `machine delete -f` and `systemctl
  reset-failed`; CLI stop and delete never touch the scope themselves (only
  `serve`'s handlers call `kill_scope`). A `machine start` killed after its
  boot helper's admission leaves a VM smolvm reads `running`, though its first
  boot's pull and init, or its workload's launch, may never have run, and a
  second `machine start` says it is already running: admission writes
  `running` and the PID before the VM is set up (`admit_vm_boot`), the CLI
  does the image's setup after the agent answers (`start_vm_named_locked`,
  src/cli/vm_common.rs), and only a SIGINT, not a SIGTERM, has a CLI start
  kill its VM (`SigintGuard`, src/process.rs). Nothing in `machine status
  --json` tells such a start from a finished one; a stop and a start redo
  what was left (`init_completed`). Ours: a step cut short ends its smolvm
  call with SIGTERM, so a start cut there reads `running`, its workload
  unlaunched, and a first boot's create is undone; re-check it.
- `machine pause --name` saves the machine's RAM, processes and disks to a
  `pause-*.smolcheckpoint` in its data dir and stops its VM; a paused machine
  pauses again as a no-op, a pause cut short leaves `pausing` or a saved file
  the record still holds, so the next pause fails "a previous pause needs
  recovery; use resume", and a stopped machine fails "must be running"
  (`PauseCmd`, src/cli/machine.rs; `pause_machine_inner`,
  src/embedded/runtime.rs; `validated_capture_source`,
  src/portable_checkpoint.rs). `machine resume --name` restores a paused
  machine, recovers a `pausing` one in place, returns at once for a running
  one and refuses any other ("machine is not paused; use start for a fresh
  boot") (`ResumeCmd`; `resume_machine_inner`). `start`, `stop` and
  `checkpoint` refuse a paused machine, and `delete -f` deletes it. A pause
  hard-links each backing layer another owner holds (the prefix's templates, a
  seed) into the machine's data dir and packs into its file one it can't link,
  such as one on another filesystem, and the next layer still pins
  (`LayerPins`, src/portable_checkpoint.rs). Ours: the host never runs
  `machine pause` or `machine resume`, and reads a machine something else
  paused by `stateOf` below.
- `machine status --name X --json` states are `created`, `running`, `stopped`,
  `paused`, `pausing`, `failed`, `unreachable` and `frozen` (`RecordState`,
  src/config.rs); an unknown name is `Error: vm not found: <name>`, exit 1
  (`status_vm_json`, src/cli/vm_common.rs; `VmNotFound`, src/data/errors.rs).
  It reports the record's `pid`.
  Ours: `RecordState`, `alive` and `stateOf` (`running`, `pausing`,
  `unreachable`, `frozen` have a live VMM), and `unknownTo`, that text; the
  host decodes `state` and `pid`, and the sizes for
  `sizes` below. Its
  `last_exit` is written only where smolvm is the VMM's parent and reaps it,
  `serve` or an embedder, never after a CLI start (src/vm_exit.rs;
  `register_vm_child`, src/process.rs).
  It reports a port count (`ports`), the booted agent rootfs's
  `agent_rootfs_digest`, and `branchable` true while a VM
  started `--branchable` runs (`branchable_now`). For a machine whose state resolves `running` and that
  publishes a port, it also runs `cat /proc/net/tcp /proc/net/tcp6` in the VM
  for `published_ports` (`status_vm_json`, src/cli/vm_common.rs;
  `probe_guest_listeners`, src/cli/port_listen.rs): a second agent connection
  and an exec of up to about 8 s, whose failure only leaves the field out, so
  a slow agent can push a status past `machineReadWait`, and every status of a
  running machine adds a line to its `agent-console.log`. `machine ls` probes
  every running VM, up to about 3 s each (`list_vms`, src/cli/vm_common.rs),
  so it is never used to read one machine.
- `machine resize --name X` with `--cpus`, `--mem` (MiB) and `--storage`
  (GiB) resizes a `running` machine live, RAM first, then vCPUs, then disks,
  each only growing (vCPUs shrink only on compatible Linux runtimes), RAM in
  128 MiB steps above the boot memory (`target_added_mib`), and keeps what it
  gave before a failure (`resize_vm`, src/cli/vm_common.rs). Any `--cpus`,
  even the count the machine has, is refused off Linux x86_64 and aarch64
  and macOS aarch64 before anything changes (`check_targets`,
  `ensure_live_compute_platform`, src/agent/live_resize.rs). Each grow records
  a durable intent for its one resource, writes the asked size to the record
  before the guest takes it, and on a later failure says to retry the same
  target, which finishes the guest's part and clears the intent; an intent
  left pending refuses a grow of another resource ("an unfinished resize
  belongs to a different target"), captures and branches, and no CLI command
  shows or reconciles it, but a RAM grow clears a RAM intent whose runtime is
  gone and whose new boot already holds its target
  (`clear_met_memory_intent`) (`grow_memory_locked`, `grow_cpus_locked`,
  `grow_disks_locked`, `begin_resize_intent`, src/agent/live_resize.rs;
  `begin_resize`, src/db/resize.rs). A guest whose driver didn't take the RAM
  growth device at boot refuses every live `--mem`, the size it has included
  ("did not take its RAM growth device", `grow_memory_locked`); smolvm's own
  kernel takes it. `machine update --name X` with `--cpus`,
  `--mem` and `--storage` (only growing) takes a stopped or created machine,
  else `InvalidState`, a running one taking only labels, egress, ports and
  its environment (`changes_only_*`): it checks the vCPUs and RAM, at least 64 MiB
  (`MIN_MEMORY_MIB`, src/data/resources.rs), grows the disks, then writes all
  three in one record update (`UpdateCmd`, src/cli/machine.rs). `create`,
  `resize` and `update` parse `--cpus` as a `u8` and `--mem` as a `u32`
  (`CreateCmd`, `ResizeCmd`, `UpdateCmd`); above 16 vCPUs `validate` only
  warns that the VM runs with 16 (`MAX_EFFECTIVE_CPUS`, src/data/resources.rs,
  documented for Hypervisor.framework), and a live vCPU grow past the VMM's
  `PROTOTYPE_CPU_STATUS` capacity is refused (`grow_cpus_locked`). The status
  JSON carries `cpus`,
  `memory_mib` and `storage_gb`, null for the default 20 GiB
  (`machine_status_json`, src/cli/vm_common.rs; `DEFAULT_STORAGE_SIZE_GIB`,
  src/data/storage.rs). Ours: the traits' `resize.running` is `grow`, so the
  core refuses a smaller disk and a running machine's shrinks before anything
  native. `resize` sends a stopped machine one `machine update` with every size
  the request names, and a running one a `machine resize` per named size, RAM,
  then vCPUs, then disk (`grown`), also a size the record holds, so asking for
  the same sizes again finishes a grow cut short: off `x64` it leaves out vCPUs
  the machine keeps, and a size it keeps that `unfinishedRefusal` refuses goes
  on to the next. `sizes` and `decodeSizes` read the record back after every
  resize and at each host's start, which reads eight at once, reading
  a null `storage_gb` as `defaultStorageGib`. A copy made from a RAM
  checkpoint, the restore of a running machine's capture or a running
  machine's fork, comes up
  with its source's vCPUs and RAM, so `rebootedFrom` boots it, stops it,
  gives it the sizes that differ from its source's with `machine update`
  and boots it again, and `copies` is `any`. The limits are traits
  (`platform/smolvm/traits.ts`). The control plane checks them before it
  records a create or a copy. It checks a resize before it records it only
  when it knows the machine's host and the machine is made. Otherwise it
  records the resize, and the host refuses it. The host checks them again
  before it runs a resize. They are: at
  least `MIN_MEMORY_MIB` of RAM; at most the RAM the CLI parses, which
  `krun_set_vm_config` takes as a `u32` too (src/libkrun/src/lib.rs in the
  pinned `libkrun` submodule), and which a host's RAM budget refuses long
  before; and at most 16 vCPUs, created, stopped or running alike, the
  `CONFIG_NR_CPUS` of the guest kernel the `libkrunfw` submodule builds for
  each architecture (`config-libkrunfw_x86_64`, `config-libkrunfw_aarch64`,
  copied as the kernel's `.config` before `olddefconfig` in its `Makefile`;
  the bundled `libkrunfw.so` is that submodule's, `lib/linux-*/libkrun.provenance`).
  A machine asked more boots with 16, logging "CPU limit of 16 reached",
  while its record keeps the count asked (measured on 1.34.1 with 17 and 32):
  `validate` only warns, and libkrun's MP table would take 254 on x86_64
  (`MAX_SUPPORTED_CPUS`, src/arch/src/x86_64/mptable.rs). libkrun reserves a
  running machine's live-resize slots for a boot of 16 or fewer, up to 16,
  and refuses a checkpoint whose CPU capacity is past "the current firmware
  limit" of 16 (`topology.vcpu_count = 16`, src/vmm/src/builder.rs; src/agent/krun.rs),
  past which `grow_cpus_locked` refuses with the VMM's
  `PROTOTYPE_CPU_STATUS` capacity. A bump re-reads `CONFIG_NR_CPUS` at the
  new `libkrunfw` commit. A live RAM grow past the region
  libkrun reserves, 64 GiB above the boot RAM cut to the guest's physical
  address width (`memory_growth_region_size`), is refused "within the
  platform aperture", which `grown` answers `Unsizable` (`apertureRefusal`):
  the row doesn't hold the boot RAM, so no trait states it. `sizable`, which
  the core calls before it admits a create, a copy or a resize, refuses as
  `Unsizable` for a live grow or a copy's RAM off `ramStepMib` (from the row's
  RAM, which is the boot memory plus earlier live steps); `traits` grows
  vCPUs live on every architecture, and `grown` passes `--cpus` always.
- Concurrent CLI calls on different machines need no serializing: an inventory
  database in WAL mode with a 15 s busy timeout (`BUSY_TIMEOUT`, src/db.rs), a
  per-VM `vm.lock`, the uid allocation lock, the store's shared/exclusive lock
  (prune waits for captures), the image-seed cache lock, and `fork.rs`'s
  fork-source lock taken by `stop_vm_named` and `delete_vm`
  (src/cli/vm_common.rs). Only a prefix's first use races (the templates
  above). Within one machine, `machine exec` first takes that fork-source
  lock, blocking with no bound, and a start holds it through its workload's
  launch, a capture through its RAM save, and a stop, a delete, a fork and a
  live grow throughout (`connect_after_startup`, src/cli/vm_common.rs;
  `capture_with_completion`, src/portable_checkpoint.rs), so an exec waits for
  each. Ours: `observeConcurrency` 8, no host-side lock around smolvm, and
  each machine's status bounded by `machineReadWait` (8 s from the read's
  start, its turn included, under the core's 9 s `stateReadWait`), so a status
  held by the busy timeout reads `unknown`; an exec beside a capture of its
  machine waits inside its `--timeout`, as README's `exec` bullet says.
- `machine exec` runs as `-u/--user`, which wins over the machine's recorded
  user, the image's `USER` resolved at first start (`ExecCmd`'s run,
  src/cli/machine.rs). A name is looked up in the image rootfs's
  `/etc/passwd`, and the exec fails when it isn't there
  (`resolve_user_token`, `resolve_process_identity`,
  crates/smolvm-agent/src/oci.rs). An explicit `--user` is refused on a
  machine with no image ("needs an image machine"), and `machine create
  --from` keeps the checkpoint's image and user (`checkpoint_workload`,
  src/portable_checkpoint.rs). An exec runs in the image's environment, with
  `HOME` the user's from `/etc/passwd` when the environment leaves it out
  (`apply_process_env`, `process_env_for`, crates/smolvm-agent/src/oci.rs),
  and with the user's primary group and every `/etc/group` entry naming it
  (`supplemental_group_ids`), in a restored container too
  (`restored_container_exec_command`, crates/smolvm-agent/src/main.rs); it
  sets no `USER` or `LOGNAME`. Ours: every create passes `--image`, and
  every exec passes `--user root`, for setup, preparation and the tailnet
  check, forks and restores included; a client's exec as another user goes
  through the guest's `sudo -n -u <user> -H` from root where the guest has
  `sudo`, as on every other runtime, for a login's environment.
- When a `machine exec` client is signalled, smolvm SIGKILLs the guest command
  and every descendant (`kill_child_on_disconnect`,
  crates/smolvm-agent/src/main.rs; `kill_child_tree`,
  crates/smolvm-agent/src/process.rs), and with them every process still
  holding the command's own stdout or stderr pipe (`own_output_pipes`,
  `pipe_writers`); a `setsid -f` child whose parent exits at once survives
  unless it kept that output. A command that exits normally kills nothing.
  The container's PID 1 is smolvm's keep-alive
  `container-init`, which the image's command is exec'd under and which reaps
  such a child. Ours: a setup killed by its timeout or a host crash runs no
  exit trap and may leave its file in `/var/tmp` (`setupRunner` in
  `apps/host/src/guest.ts`); `start` scripts daemonize with `setsid -f`, and
  ours (tailscaled in `guest.ts`, the provider's recipe) redirect its output; a
  guest script that passes its timeout, or a step cut short, has `exec.ts`
  end its command in the guest, as README's `exec` bullet says, and then ends
  the client, so smolvm kills what is left: measured with 1.34.1, a client
  killed by TERM or KILL, a host timeout and a host stop each left none of a
  cut command's processes in the guest.
  Live on 1.31.1: a SIGTERM to the client ended it with 143 and the guest
  command with it; a `machine stop` or `machine pause` while an exec ran
  returned at once and ended the exec with exit 1, "io operation failed:
  connection closed", its command gone after a resume; an exec of a stopped
  machine exits 1, "is not running". Ours: a guest script ended that way is
  `ScriptFailed`, with smolvm's message in its last output.
- A `machine exec` sent while `machine start` is still making the guest's
  container waits for that start, through the fork-source lock (above), read
  from source; on 1.34.1 it made the start fail ("smolvm-fork-ready: No such
  file", "`/bin/bash` not found"), and 1.37.7 is unmeasured. Ours: a guest command runs only in a
  step holding the machine's lease, so never during a start the host runs.
- smolvm's log lines, which errors carry, are coloured even into a pipe unless
  `NO_COLOR` is set (tracing-subscriber, `NO_COLOR` in `src/fmt/fmt_layer.rs`,
  at the version in smolvm's `Cargo.lock`). Ours: `NO_COLOR=1`.
- The per-VM `agent-console.log` records each guest command's arguments, not its
  stdin; each boot keeps the last one as `agent-console.prev.log`. The image's
  own workload writes its output to the VM's `workload.log`
  (src/workload_log.rs), which exec output never reaches. Ours: setup scripts
  and the preparation seed go on stdin; preparation's text in that log
  carries no secret.
- Every record change, checkpoint and restore appends a line to a usage
  journal under `<data root>/.local/share/smolvm/usage/`, with an `install_id`
  beside it and a sharing path, which is off unless configured (src/usage.rs);
  `SMOLVM_USAGE=0` turns it off, checked before every write
  (`recording_enabled`). Ours: set; a host has no use for an install id or
  usage sharing.

**Supervision and root**

- The CLI starts the VMM as a detached child, in its own process group, in the
  caller's cgroup, with the CLI's environment (`start_via_subprocess`,
  src/agent/manager.rs). `SMOLVM_VM_USE_SCOPE=1`, root only, gives each VM
  `smolvm.slice/smolvm-vm-<name>.scope` with its limits (`is_available`,
  `scope_name`, `adopt_into_scope`, `VM_SLICE`, src/systemd_scope.rs; read in
  `start_via_subprocess`), so it survives the launching unit, with no unit
  files. systemd makes the top-level slice on demand, and only `serve` sets
  its CPU and memory limits (`configure_vm_slice`,
  `configure_vm_slice_memory`, from `SMOLVM_HOST_RESERVED_CPUS` and
  `_MEMORY_MB`): `MemoryMax` at physical RAM less `host_reserved_memory_mib`,
  6% of it, at least 8 GiB and at most a quarter, runtime-only. Ours:
  `environment()` sets it; a host restart keeps VMs; README's install writes
  a `smolvm.slice` unit with `MemoryMax=97%`, and the default RAM budget
  leaves `host_reserved_memory_mib` (`reservedMib`), at least 6%, so
  admission stops below the cap; the VMs together share one CPU weight beside
  `system.slice`, the host's. A smolvm that sets these limits from the CLI,
  renames `VM_SLICE` or changes the reserve's formula changes this. The CLI
  bounds only a branch's admission and a pack's helper RAM by host memory,
  which also reads `smolvm.slice`'s `memory.max` (`host_memory_stats`,
  src/process.rs), so with that unit a full slice gives `pack create`'s
  helper less, from 4 GiB down to 1 GiB (`helper_memory_for`,
  src/pack_export.rs).
- `SMOLVM_BOOT_BINARY` arms a parent-death watchdog (`watch_parent`,
  src/agent/launcher.rs; read in `start_via_subprocess`), but for `machine
  start`, which never arms it (`watch_parent: Some(false)`,
  src/cli/vm_common.rs); `machine run` without `--detach` arms it whatever
  the environment. Ours: never set, and the host never runs `machine run`.
- As root each VM runs as its own uid from 2000000 up, with only the kvm group
  and no capabilities (`VM_UID_BASE`, `allocate_vm_uid`, `drop_privileges`,
  src/process.rs), in a 0700 directory; a restore gets a fresh uid. The uid
  registry is the data root's own (`<data root>/.cache/smolvm/uids`,
  `vm_uid_registry_dir`, src/agent/manager.rs), and a uid is skipped only
  while some process runs as it when first claimed (`uid_has_processes`), so
  two inventories on one machine can hand out the same uids. Each start adds
  others-execute to every directory above its data root, agent rootfs and
  registry (`ensure_traversable`, src/process.rs, called in
  src/agent/manager.rs), and each boot, before it drops to the VM's uid,
  checks what that uid needs, adding only read and search bits within the
  agent rootfs and refusing the boot for a path it can't fix ("[vm-access]
  refusing to boot"; `ensure`, src/vm_access.rs, called in
  src/internal_boot.rs). The agent rootfs is exported to the guest
  read-only. Ours: guests can't write
  the shared agent rootfs, and a smolvm host refuses to start while another
  process holds `boxLock`, an abstract socket (`one-per-box.ts`), so no two
  hosts on a box run VMs under the same uids.
- As root every restore creates `/dev/shm/smolvm-restore` and leaves it; only
  `machine pause`/`resume` stage RAM there; `SMOLVM_RESTORE_TMPFS=0` turns it
  off at no cost (`restore_tmpfs_root`, src/portable_checkpoint.rs). Ours: set
  on every call.
- As root every `--store` capture makes `/dev/shm/smolvm-capture` (0711) and
  leaves it, and stages the RAM image in a private directory there, removed
  after, when `/dev/shm` has room for 1.25 × the machine's RAM plus 1 GiB and
  `MemAvailable` is twice that (`capture_tmpfs_root`,
  `runtime_capture_dir_preferring_tmpfs`, src/portable_checkpoint.rs), less
  what the same CLI process reserved for its other captures (`TMPFS_RESERVED`,
  in memory). Nothing turns it off, and only `serve` sweeps entries there
  older than 6 hours, another inventory's included
  (`sweep_abandoned_checkpoint_scratch`). The private directory is a `checkpoint-capture-` `TempDir`
  of the CLI's, owned by the VM's uid, which the VMM writes the RAM image
  into and the CLI removes as it drops it (`runtime_capture_dir_at`), so a
  CLI killed mid-capture leaves it holding what was written (one was left
  empty on 1.34.1 by a host's stop, measured). Ours: that RAM is outside the
  RAM budget while a capture runs, and nothing removes a leftover: the path
  is the box's whatever the data root, and each data root counts uids up
  from the same base, so a host can't tell its own leftover from another
  smolvm's capture that still runs. README tells the operator.
- Each VMM sets its own `oom_score_adj`: −500 for a branchable machine
  (`SMOLVM_FORKABLE`, which `start --branchable` passes), +500 for a clone or
  a first boot from a restore (`SMOLVM_SNAPSHOT_DIR`, set while a restore is
  pending), 0 otherwise; `SMOLVM_OOM_VICTIM_ORDER=0` keeps every score at 0
  (`oom_score_adj_for`, src/process.rs, applied in src/internal_boot.rs).
  Ours: set, so every VM keeps 0; else a host OOM would kill the clankerbox
  host before any created machine, and a fresh restore or fork before
  anything.
- The guest's `/dev/shm` is half its RAM (`shm_size`,
  crates/smolvm-agent/src/oci.rs), inside `--mem`. The workload's `/tmp` is
  part of its root filesystem, an opaque directory in the overlay's upper
  layer under `/storage`, on the storage disk, not a tmpfs (`tmp_on_root`,
  crates/smolvm-agent/src/oci.rs). Each boot but a fork clone's moves the
  previous one into the overlay's `.tmp-trash` in one rename and deletes it
  in the background (`reset_workload_tmp`, `TMP_TRASH_DIR`,
  crates/smolvm-agent/src/storage.rs). A boot that can't make the fresh one
  opaque keeps a tmpfs `/tmp`, inside `--mem` (`TMP_KEEP_TMPFS_MARKER`).
  Ours: the RAM budget counts `--mem` alone, and `/tmp` counts against
  `diskGib`.
- Every boot adds two live virtio-fs devices, rooted in empty directories in
  the VM's data dir (`ATTACH_TAG_RW`, `ATTACH_TAG_RO`,
  crates/smolvm-protocol/src/lib.rs; `launch_agent_vm`,
  src/agent/launcher.rs); only `machine mount add`, `serve`'s mounts and
  `smolvm engine` share a host directory through them (src/attach.rs), and
  libkrun refuses creating anything in a
  device's root (libkrun's src/devices/src/virtio/fs/live_fs.rs, at the
  `libkrun` submodule's commit). Ours: the host never runs `machine
  mount`, so a guest reaches no host directory through them.

**Network**

- `machine create --net` is outbound access, enabled only for `--net` or an
  allow list (`resolve_egress_flags`, src/cli/machine.rs), `--allow-udp`
  (`append_allow_udp`, src/cli/vm_common.rs), a deny list or
  `--block-private` (`prepend_deny_cidrs`, `apply_block_private`,
  src/cli/vm_common.rs), never for `-p`; a `-p`-only machine is denied all
  egress.
  Ours: every create passes `--net --net-backend virtio-net -p <port>:22`.
- `-p` binds loopback, or `SMOLVM_PUBLISH_ADDR`, which the VMM reads, and
  `[::1]` beside an address other than `0.0.0.0`; only a loopback bind refused
  for its port falls back to the wildcard, filtered by peer (`publish_addr`,
  `bind_with`, crates/smolvm-network/src/publish_bind.rs). The VMM binds
  them at every boot, a `resume` included, which launches as a start does
  (`resume_vm`, `launch_from_record`, src/embedded/control.rs): the IPv4 one
  must bind, and a port another program holds there fails the boot "cannot
  publish host TCP …: Address already in use" with the guest's console
  (measured on 1.34.1 for a start), while the IPv6 one is skipped when it can't
  (`bind_v6`). `machine update` moves a stopped machine's forwards (`-p`,
  `--remove-port`) but refuses a paused one (`InvalidState`, `UpdateCmd`'s
  `run`, src/cli/machine.rs). Ours: `SMOLVM_PUBLISH_ADDR` is the host's
  `listen.address`; a make's claim probes the IPv4 address before the port
  is given, and `admit` probes a machine's port before every boot of it but
  a running resize's (`checkPort`, `machine-ports.ts`), answering
  `Capacity` with no smolvm call where another program holds it.
- Setting `SMOLVM_PUBLISH_ADDR` makes the egress floor strict by default; the
  values are `strict`, `metadata` and `off` (`floor_mode`,
  crates/smolvm-network/src/egress.rs), and no per-machine flag weakens strict
  (`with_private_floor`). Strict refuses loopback, link-local, private ranges,
  100.64.0.0/10, multicast and 240.0.0.0/4 (`is_reserved_v4`), fc00::/7 (its
  `0xfc00` test) and ff00::/8 (`is_floored`), but not the host's public
  addresses; every mode refuses the clouds' IPv6 metadata addresses. A flow to
  the gateway, which `host.docker.internal` names, is held to the policy at
  the host loopback address it reaches too (`host_connect_addr`,
  `allows_flow`). With neither `SMOLVM_PUBLISH_ADDR` nor
  `SMOLVM_EGRESS_FLOOR` set, the floor leaves host loopback open
  (`SMOLVM_ALLOW_HOST_LOOPBACK`, true by default, which strict ignores;
  `machine run --allow-host-loopback` sets it). Ours: `SMOLVM_EGRESS_FLOOR=strict`; guests
  can't reach the host's API or any tailnet peer; no host service may listen
  on a public address.
- The virtio-net gateway answers UDP port 53 at every address and TCP port 53
  at its own (`stack.rs`, crates/smolvm-network). UDP goes through a
  host-side cache to up to three of the host's `/etc/resolv.conf`
  nameservers, IPv6 ones and a loopback stub such as systemd-resolved's
  127.0.0.53 included, else systemd-resolved's uplinks, else 1.1.1.1 and
  8.8.8.8 (`dns_forwarder_upstreams`, src/data/network.rs;
  `MAX_UPSTREAM_RESOLVERS`, crates/smolvm-network/src/lib.rs); TCP goes to
  the first IPv4 one (`effective_dns`, `select_dns`). Both are dialled from
  the host, where the egress floor doesn't apply. So guests resolve names through the host's own
  resolver, tailnet names included where it serves them, though the floor
  still refuses connecting to the answers. smolvm refuses to capture a machine
  with custom DNS (`validate_capture_profile`, src/portable_checkpoint.rs), so
  `--dns` is no way out. Ours: no DNS setting.
- A checkpoint with published ports refuses any backend but virtio-net
  (`validate_compatibility`, src/portable_checkpoint.rs); a restore reuses the
  checkpoint's host ports verbatim (`checkpoint_network`,
  `validate_compatibility`); `create --from` a live checkpoint
  refuses every option that differs from what the checkpoint holds, by name,
  and takes `-p` only to move the host side of its captured guest ports, an
  empty `-p` keeping them (`resolve`, `SpecSource::Checkpoint`,
  src/machine_spec.rs, called in `run_from_smolmachine`, src/cli/machine.rs).
  and refusing a `-p` for a checkpoint that holds no forward ("must keep the
  same guest ports"). Ours: a restore or fork
  passes `-p <port>:22`, every machine's one forward, in the create
  (`createdFrom`, `unpacked`).
- smolvm's own fork ports come from 20000–31999: `CLONE_PORT_FLOOR` (20000) up
  to `CLONE_PORT_CEILING` (32000), which is excluded (`alloc_free_host_port`,
  src/agent/fork.rs), and a branch takes one only when it pins no `-p` and
  its source publishes ports, one per port (`clone_rec.ports`, src/agent/fork.rs).
  The CLI allocates no other host port range: `--auto-ports`, off unless
  given, publishes each guest port it sees, 1024 or above, on the same host
  port (src/network/auto_ports.rs), and only the embedded library asks the
  OS for one (`publish_atomic`). Ours: the host runs no `machine branch` and
  no `--auto-ports`, so smolvm picks no port of its own, and a smolvm host's `machinePorts` (10000–19999 by default,
  `defaultMachinePorts` in `settings.ts`) may lie in that range; only
  its box's ephemeral ports are refused (`ephemeralPorts`, which
  `platform/box.ts` reads and `composition/config.ts` checks;
  `config.test.ts`). A bump
  that has smolvm pick a port another way brings the refusal back.

**Checkpoints, forks and identity**

- Capture refuses a machine that isn't running ("machine '…' must be running",
  `validated_capture_source`, src/portable_checkpoint.rs), but a `frozen`
  branch base, which it captures only standalone, refusing it with `--store`
  (`capture_with_completion`). Started
  `--branchable`, a machine's capture defers its RAM save and pauses it only
  briefly, and a restore reads its RAM in place; without it a store capture
  falls back to a synchronous save, pausing it for the whole RAM write
  (`declined_deferred_save`). A branchable machine gets no idle balloon
  reclaim. Every capture first trims the guest's writable disks (`fstrim`,
  an exec of up to 300 s; `trim_guest_disks`, src/agent/fork.rs), then
  compacts the guest's memory (another of up to 300 s) and hints its free
  pages, all best-effort (`release_free_guest_memory`). `machine resume` takes no `--branchable`,
  and resumes branchable only on x86_64 Linux (`resume_vm`,
  src/embedded/control.rs). Ours: every start passes `--branchable`; a
  capture or fork of a stopped machine packs its disk (`packed`) instead, and
  one of a running machine takes a store capture (`captureRam`); no bound on
  capture.
- Capture is atomic (temp file, fsync, publish without clobbering,
  `pack_artifact_inner`, crates/smolvm-pack/src/packer.rs). A restore
  directory is built under a `-partial` name, marked pending, renamed into
  place (`install_with`, src/portable_checkpoint.rs), and a failed create's
  machine is removed by the reservation it made, unless another process owns
  it (`CreationOwner`'s `drop`, src/db/launch_admission/creation.rs). A store checkpoint publishes with
  `RENAME_NOREPLACE` and a parent fsync (`publish`,
  crates/smolvm-checkpoint/src/store.rs). Ours: no checks of our own around
  either.
- smolvm records and enforces CPU, memory, disk sizes, platform, CPU contract,
  guest CPU features, clock, state origin and network
  (`validate_compatibility`, src/portable_checkpoint.rs), but not the engine
  build, and its ABI string (`RUNTIME_ABI`) has stayed the same across libkrun
  changes to restored device state, a vCPU's KVM nested state and its CPUID
  among them. Only a branch compares engines: the build its source was
  started by, on its record, with its own (`engine_build`; `ENGINE_BUILD`,
  src/lib.rs), or the source VMM's binary for a record without one
  (`source_runs_another_engine`, src/agent/fork.rs). The agent rootfs it does
  follow: each boot records the content digest of the rootfs it booted
  (`agent_rootfs_digest` in `VmRecord`, src/config.rs;
  `cached_agent_rootfs_digest`, crates/smolvm-pack/src/assets.rs), a
  checkpoint or pause carries it with a copy of the tree, and a restore or
  resume boots the rootfs with that digest: the installed one when it
  matches, else a copy the restore installs from the checkpoint into
  `<data root>/.cache/smolvm/agent-rootfs-store/` (`pin_restore_rootfs`,
  src/portable_checkpoint.rs; `resolve`, src/agent/rootfs_store.rs), which
  nothing outside tests prunes. A checkpoint without a digest is unpacked
  there to learn one (`install_tar`). A resume, which keeps its identity, runs
  `/bin/true` in the guest before it returns (`probe_restored_guest`,
  src/agent/fork.rs). Ours: `pin`, so a checkpoint is restored only under the
  release that saved it, and a running machine is captured or forked only
  when its VM booted under the host's (`pinned` and `copiedPinned` in
  `apps/host/src/operations.ts`, over the host contract's `pinRefusal`); under it a
  restore's digest is the installed rootfs's, so the store stays empty. If
  smolvm starts enforcing the engine build itself, the pin could go.
- Store mode: `--store` with `--history 0` (the default keeps 32 generations, so
  deleting older checkpoints frees nothing until the newest goes), then
  `checkpoint-prune`; the store's `objects/` layout (`prune`,
  crates/smolvm-checkpoint/src/store.rs, read in `smolvm.ts`). A restored
  machine holds no reference into the store (no `.pack-shared`, no hard
  links): each store restore materializes the checkpoint privately
  (`machine_layers_cache_dir`, src/agent/manager.rs; `run_from_smolmachine`,
  src/cli/machine.rs: a checkpoint directory is `stored`, which takes neither
  the shared extractions, leases and `.pack-shared` of single-file artifacts
  nor the delta import), so a fork's store is removed whole under its running
  child, and two creates from one checkpoint only read its `objects/`. A CLI
  capture into another store is whole, not a delta of the checkpoint it was
  restored from (that is `serve`'s), and `prune` frees only objects with one
  link. The restore cache `vms/_restore-checkpoints` survives every command;
  `--restore-cache-entries 0` turns it off. The store's `lineage/<id>.json`
  grows by a small file per capture, which prune never removes. Ours: one
  store per host, fork stores removed whole, restore cache off.
- Fork and restore re-mint the SSH host keys, `/etc/machine-id` and the hostname,
  the restored container's UTS namespace included, and map the new hostname to
  127.0.1.1 in `/etc/hosts`, never removing the source's line
  (`build_rejuvenation_script`, `rejuvenation_hosts_script`,
  src/agent/fork.rs; `finalize_live_restore`, src/portable_checkpoint.rs),
  retrying three times, then deleting the clone (`rejuvenate_clone`,
  `REJUVENATE_ATTEMPTS`), each try a `/bin/sh -c` of up to 120 s. `create
  --from … --keep-identity` skips it. The re-mint only stirs the RNG pool (its
  `/dev/urandom` write; `rejuvenate_clone`'s doc: no `RNDADDENTROPY` or
  VMGENID), and the guest has no vmgenid, so restores of one RAM state got
  duplicate host keys (4 distinct of 20). A running sshd is not touched, and
  the kernel `boot_id` is not re-minted. Ours: preparation reseeds the RNG
  (`/dev/random` plus `RNDRESEEDCRNG`), re-mints the keys and SIGHUPs sshd on
  every runtime, whatever smolvm did.
- The checkpoint store (crates/smolvm-checkpoint/src/store.rs) keeps each
  checkpoint as `<store>/<name>.checkpoint/`, its `checkpoint.json` beside hard
  links into `<store>/objects/`, each object named by the SHA-256 of its
  plaintext (`digest`, #L85) and holding that chunk compressed, so an
  object's name tells its bytes on every host. A capture in progress leaves
  `.capture-owner` in the directory (#L28). `checkpoint-prune` removes each
  object with one link left (#L1701), and adopting objects into the store
  hashes only those the checkpoint's index names and takes one that is there
  already as done (`adopt_objects`, #L3292). A restore checks the lineage ids
  in `checkpoint.json` and needs no file beside it but the objects
  (`validate_lineage_ids`, src/portable_checkpoint.rs). Ours: a publish uploads each
  `objects/<64-hex>` file under `objects/smolvm/<name>` only when the bucket
  lacks it, and every other file, `checkpoint.json` and `generations/*`
  included, as 16 MiB gzip pieces under `objects/pieces/<sha>`, the SHA-256 of
  the piece's plaintext, skipping each piece of zeros; a fetch links an object
  the host's store holds already, downloads the rest into `<native>.fetching/`,
  links each object into `objects/` and renames the directory into place, and a
  host start removes any `.fetching/` left; a delete prunes after removing the
  directory. A store whose objects are named or linked otherwise would make
  every fetch download all of it, or a prune drop what a fetch linked.
- `machine branch --from B --name C` needs `B` started `--branchable`, and the
  host calls it nowhere. Its first branch asked to freeze the source pauses `B`'s VMM for good, holding its RAM, and keeps
  the RAM state each later branch reuses; `B` then reads `frozen`
  (`ForkSourcePolicy::Freeze`, `retained_fork_snapshot`, src/agent/fork.rs).
  No command freezes a source without a child, and a frozen source with no
  child deletes. `-p` gives the child exactly those TCP forwards
  (`pinned_ports`, src/agent/fork.rs), where without it each of `B`'s is
  remapped (`port_remaps`). The child keeps `B`'s sizes and network, and is
  branchable only with `--branchable`. `status --json` and `ls --json` name
  its source in `parent_machine` (src/cli/vm_common.rs). `delete --force`
  refuses a source with any child, a stopped or dead one too ("is the fork
  base for", `ensure_fork_base_delete_is_safe`, src/cli/vm_common.rs). Each
  child's re-mint runs `ssh-keygen -A` only when `/etc/ssh/ssh_host_*_key`
  exists, and sets the guest's clock, never the host's (`date -u -s`,
  `build_rejuvenation_script`, src/agent/fork.rs). A child of a frozen source
  whose disk chain is deeper than 8 layers is layered over a fold of it, or
  else a copy the source owns and its later children share
  (`shallow_clone_base`, `CLONE_BASE_COMPACT_AT_DEPTH`,
  src/agent/fork/compact.rs). `create --from` a checkpoint with no `-p`
  (`resolve`, src/machine_spec.rs) restores the forwards its `checkpoint.json` holds
  (`manifest.checkpoint.network.ports`; `INDEX`,
  crates/smolvm-checkpoint/src/store.rs; `CheckpointNetwork`,
  crates/smolvm-pack/src/format.rs). `checkpoint.json` records the smolvm that
  captured it in `manifest.smolvm_version` (`PackManifest::new`,
  crates/smolvm-pack/src/format.rs; `capture_with_completion`,
  src/portable_checkpoint.rs). `create --from` a stored checkpoint with
  `--restore-cache-entries 0` only reads the checkpoint's directory
  (`materialize_with_base`, crates/smolvm-checkpoint/src/store.rs). Branch
  admission refuses a child the host's memory, less the growth promised to
  running children and bounded by `smolvm.slice`, can't hold ("branch needs
  at least"; `admit_branch_memory`, src/agent/fork.rs). Ours: the host
  branches nothing. An older host parked a base of each template build's
  copy, `base_<boot ID>_<copy>`, frozen by a child, `<base>_freeze`, and a
  build's creates branched it; a host retires each such base at its start and
  after it deletes a machine whose `parent_machine` is one, deleting the
  freezer and then the base, which smolvm refuses while a child is left
  (`pinnedRefusal`), so a base goes with its last child (`retire`,
  `retireBases`, `orphaned`). The RAM budget counts each VM `machine ls`
  names as a base or a seed build by its scope's `MemoryCurrent`
  (`heldMib`).

**Why things are avoided** (re-check whether the reason still holds)

- `machine branch` of a client's machine: branch children pin their source.
  `stop` refuses a frozen source while any child's VMM runs, a stopped source
  never starts again while it has a child, and `delete` and a disk resize
  refuse one with any child (`has_frozen_fork_state`,
  src/agent/state_probe.rs; "is the fork base for" in `stop_vm_named`,
  `stop_blocking_dependent_clones`, src/agent/fork.rs;
  `ensure_fork_base_delete_is_safe`, `expand_disks`, src/cli/vm_common.rs).
  Ours: a fork is a checkpoint plus a restore, or a pack of a stopped
  machine, and the host branches nothing.
- Bare VMs: copied-up files gave `Stale file handle` after a cold boot, from
  the root overlay's `index=Y` over a virtiofs lower; the root overlay is now
  `index=off` (`setup_persistent_rootfs`, crates/smolvm-agent/src/main.rs),
  and libkrun numbers each virtio-fs session's nodeids from a random base, so
  an earlier boot's origin handle goes stale rather than naming another file
  (libkrun's src/devices/src/virtio/fs/inode_alloc.rs), untried. Ours:
  machines always run an image.
- Packs: an image export's guest `tar` drops every xattr,
  `security.capability` included (no `--xattrs`, crates/smolvm-agent/src/main.rs).
  Ours: no `disk` checkpoints on smolvm.
- `smolvm serve`: a process-global agent rootfs and HOME, forced virtio-net and
  its own egress floor (src/api/handlers/); its exec sessions now stream
  output and stdin and survive a dropped connection (src/api/exec_sessions.rs),
  untried here.
  The embedded engine: exec stdin only as text, one runtime per process
  (src/embedded/), no stability statement. Ours: the CLI.

## Verify

- Unit: `vp test` in `apps/host` (`tests/platform/smolvm/smolvm.test.ts`
  fakes each smolvm call as the tested release answers it, and
  `tests/requirements.test.ts` checks README's floor) and `packages/sdk`
  (`ids.test.ts`), then `vp run --no-cache ready`. Update a fake only to match
  smolvm's real behaviour at the target.

## After

- Raise `minimumVersion` only when the code comes to depend on something the
  target added or fixed, and say why in the commit message; otherwise the
  floor stays. Set the tested release in README (`git grep` for the old one)
  and Notation above. Move every smolvm permalink to the target's
  tag and the line its code now sits on, edit a claim only where the target
  changed it, and add claims the new release introduced.
- Tell the operator what moving a host to the new release does, as README's
  Upgrading smolvm says, and fix that section where the target changes it.
- Report the tag transition, the claims that changed and their fixes, the checks
  actually run, optional opportunities (with touchpoints and the smallest useful
  check), and remaining runtime resources and retained disk separately.
