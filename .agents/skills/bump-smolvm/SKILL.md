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
  `apps/host/src/platform/smolvm/smolvm.ts`. The floor is 1.37.7, the tested
  release, as the code takes the not-found text of 1.37.0, the templates'
  unshared expansion of 1.37.0 and live vCPUs on Linux aarch64 of 1.37.2 (each
  claim below), and only 1.37.7's source was read. `git grep -n '<old
  version>'` finds every place the tested release appears. README pins the
  `ubuntu` base by digest.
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
  `listen.address`, `SMOLVM_EGRESS_FLOOR=strict`,
  `SMOLVM_VM_USE_SCOPE=1`, `SMOLVM_OOM_VICTIM_ORDER=0`, `SMOLVM_USAGE=0` and
  `NO_COLOR=1`; never `SMOLVM_BOOT_BINARY` or `SMOLVM_MACHINE_NAME` (the
  default of every `--name`, `ENV_SMOLVM_MACHINE_NAME`, src/data/consts.rs).
  The claims below give each variable's reason; re-check the set as a whole,
  and any variable the target adds.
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
  clean. On 1.37.7 they don't: CI runs
  `.github/smolvm-concurrent-first-starts.sh`, three rounds of six machines
  created from `ubuntu`, with neither plain template in the prefix, then
  started at once, and fails unless every start and an exec in
  each succeed, both templates match `zstd -d --sparse` of their `.zst`, and
  no `.smolvm-template-*` file is left. If it fails at a bump, pre-expand at
  install again.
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
  (`Reference::parse`, src/registry.rs). A configured mirror for `docker.io`
  rewrites the reference before the pull, and the guest caches the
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
  (README).

**Names and paths**

- A VM name is at most 128 characters, starts with a letter or digit, uses only
  `[A-Za-z0-9_-]`, has no `--` and no trailing `-` (`validate_vm_name`,
  src/data/mod.rs); the scope name `smolvm-vm-<name>.scope` adds nothing
  stricter (`scope_name`, src/systemd_scope.rs). Ours: the contract's `Name`
  rule; `machineName` and `scopeName` in `smolvm.ts`, and
  `smolvmAccepts` in its test.
- smolvm deletes a VM whose name begins `image-seed-` once it is 30 minutes
  old or the process whose PID its name ends with has gone, at its next seed
  build (`reap_stale_builders`, `builder_owner_gone`, src/image_seed.rs), and
  one whose name begins `init-bake-` once it is 30 minutes old, at its next
  init bake (`gc_stale_bake_machines`, src/cli/machine.rs). It names a seed
  build `image-seed-<16 hex of its key>-<pid>` (`builder_name`), and a SIGINT
  or SIGTERM to a CLI start during its seed build deletes the builder before
  the CLI exits (`interruptible`). Ours: `machineName` in `smolvm.ts` begins every
  machine's VM `cbx-`, which no builder's name begins, and `seedBuilder`,
  which `heldMib` counts until smolvm deletes it; a host removes none itself,
  as it ends its calls with SIGTERM.
- A machine's sockets live under `<data root>/.cache/smolvm/vms/<16 hex>/`, so
  the control socket's path depends only on the data root (`vm_data_dir`,
  src/agent/manager.rs; `control_socket_path`, src/agent/fork.rs), and no
  other socket there is longer on virtio-net: only a machine without it gets
  the longer `port-forward.sock`, checked, and left out when too long
  (`PORT_FORWARD_SOCKET`, src/network/port_forward.rs; `launch_agent_vm`,
  src/agent/launcher.rs), and only a machine with credential bindings serves
  the longer, unchecked credentials socket (`CREDENTIALS_SOCKET`,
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
  `BootProgress`). Ours: no bound on start or create.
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
  smolvm refuses a machine something else paused. Only a stopped builder
  can publish. The RAM budget counts `unreachable` as running.
  The ping's socket waits 3 s to read and 3 s to write, and a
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
  (`released`, over `Probes.ended`), for at most `exitWait`, failing with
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
- Check how the host reads VMs paused outside clankerbox. smolvm refuses
  to start or stop one, but `delete -f` deletes it (`PauseCmd`, src/cli/machine.rs).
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
  For a machine whose state resolves `running` and that
  publishes a port, it also runs `cat /proc/net/tcp /proc/net/tcp6` in the VM
  for `published_ports` (`status_vm_json`, src/cli/vm_common.rs;
  `probe_guest_listeners`, src/cli/port_listen.rs): a second agent connection
  and an exec of up to about 8 s, whose failure only leaves the field out, so
  a slow agent can push a status past `machineReadWait`, and every status of a
  running machine adds a line to its `agent-console.log`. `machine ls` probes
  every running VM, up to about 3 s each (`list_vms`, src/cli/vm_common.rs),
  so it is never used to read one machine.
- `machine update --name X` with `--cpus`,
  `--mem` and `--storage` (only growing) takes a stopped or created machine,
  else `InvalidState`, a running one taking only labels, egress, ports and
  its environment (`changes_only_*`): it checks the vCPUs and RAM, at least 64 MiB
  (`MIN_MEMORY_MIB`, src/data/resources.rs), grows the disks, then writes all
  three in one record update (`UpdateCmd`, src/cli/machine.rs). `create`
  and `update` parse `--cpus` as a `u8` and `--mem` as a `u32`
  (`CreateCmd`, `UpdateCmd`); above 16 vCPUs smolvm only
  warns that the VM runs with 16 (`MAX_EFFECTIVE_CPUS`, src/data/resources.rs,
  documented for Hypervisor.framework). The status
  JSON carries `cpus`,
  `memory_mib` and `storage_gb`, null for the default 20 GiB
  (`machine_status_json`, src/cli/vm_common.rs; `DEFAULT_STORAGE_SIZE_GIB`,
  src/data/storage.rs). Ours: the core refuses a smaller disk before
  anything native, and stops a running machine before it resizes it, for the
  control plane to start again, so the host never calls `machine resize`. `resize` sends the
  stopped machine one `machine update` with every size the request names. `sizes` and `decodeSizes` read the record back after every
  resize and at each host's start, which reads eight at once, reading
  a null `storage_gb` as `defaultStorageGib`. Its traits offer every size class
  (`platform/smolvm/traits.ts`), as each is within smolvm's bounds: at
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
  smolvm only warns, and libkrun's MP table would take 254 on x86_64
  (`MAX_SUPPORTED_CPUS`, src/arch/src/x86_64/mptable.rs). A bump re-reads
  `CONFIG_NR_CPUS` at the new `libkrunfw` commit, which must stay at least
  `xlarge`'s 16 vCPUs.
- Concurrent CLI calls on different machines need no serializing: an inventory
  database in WAL mode with a 15 s busy timeout (`BUSY_TIMEOUT`, src/db.rs), a
  per-VM `vm.lock`, the uid allocation lock, the image-seed cache lock, and `fork.rs`'s
  fork-source lock taken by `stop_vm_named` and `delete_vm`
  (src/cli/vm_common.rs). Only a prefix's first use races (the templates
  above). Within one machine, `machine exec` first takes that fork-source
  lock, blocking with no bound, and a start holds it through its workload's
  launch, a stop and a delete throughout (`connect_after_startup`,
  src/cli/vm_common.rs), so an exec waits for each. Ours:
  `observeConcurrency` 8, no host-side lock around smolvm, and
  each machine's status bounded by `machineReadWait` (8 s from the read's
  start, its turn included, under the core's 9 s `stateReadWait`), so a status
  held by the busy timeout reads `unknown`.
- `machine exec` runs as `-u/--user`, which wins over the machine's recorded
  user, the image's `USER` resolved at first start (`ExecCmd`'s run,
  src/cli/machine.rs). An explicit `--user` is refused on a machine with no
  image ("needs an image machine"). Ours: every machine runs an image and
  every exec passes `--user root`, for setup and preparation too.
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
  `apps/host/src/guest.ts`); `start` scripts must redirect output when they daemonize with `setsid -f`. A
  guest script that passes its timeout, or a step cut short, has `exec.ts`
  end its command in the guest, as README's `exec` bullet says, and then ends
  the client, so smolvm kills what is left: measured with 1.34.1, a client
  killed by TERM or KILL, a host timeout and a host stop each left none of a
  cut command's processes in the guest.
  Live on 1.31.1: a SIGTERM to the client ended it with 143 and the guest
  command with it; a `machine stop` while an exec ran
  returned at once and ended the exec with exit 1, "io operation failed:
  connection closed"; an exec of a stopped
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
- Every record change appends a line to a usage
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
  a `smolvm.slice` unit with `MemoryMax=97%`, and the RAM budget
  leaves `host_reserved_memory_mib` (`reservedMib`), at least 6%, so
  admission stops below the cap; the VMs together share one CPU weight beside
  `system.slice`, the host's. A smolvm that sets these limits from the CLI,
  renames `VM_SLICE` or changes the reserve's formula changes this. The CLI
  bounds a pack's helper RAM by host memory,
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
  src/process.rs), in a 0700 directory. The uid
  registry is the data root's own (`<data root>/.cache/smolvm/uids`,
  `vm_uid_registry_dir`, src/agent/manager.rs), and a uid is skipped only
  while some process runs as it when first claimed (`uid_has_processes`), so
  two inventories on one machine can hand out the same uids. Each start adds
  others-execute to every directory above its data root, agent rootfs and
  registry (`ensure_traversable`, src/process.rs, called in
  src/agent/manager.rs), and each boot, before it drops to the VM's uid,
  checks what that uid needs, adding only read and search bits within the
  agent rootfs and refusing the boot for a path it can't fix ("[vm-access]
  refusing to boot"; `vm_access::ensure`, src/vm_access.rs, called in
  src/internal_boot.rs). The agent rootfs is exported to the guest
  read-only. Ours: guests can't write
  the shared agent rootfs, and a smolvm host refuses to start while another
  process holds `boxLock`, an abstract socket (`one-per-box.ts`), so no two
  hosts on a box run VMs under the same uids.
- `SMOLVM_OOM_VICTIM_ORDER=0` keeps every VMM's `oom_score_adj` at 0
  (`oom_score_adj_for`, src/process.rs, applied in src/internal_boot.rs).
- The guest's `/dev/shm` is half its RAM (`shm_size`,
  crates/smolvm-agent/src/oci.rs), inside `--mem`. The workload's `/tmp` is
  part of its root filesystem, an opaque directory in the overlay's upper
  layer under `/storage`, on the storage disk, not a tmpfs (`tmp_on_root`,
  crates/smolvm-agent/src/oci.rs). Each boot moves the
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
  them at every boot. The IPv4 one
  must bind, and a port another program holds there fails the boot "cannot
  publish host TCP …: Address already in use" with the guest's console
  (measured on 1.34.1 for a start), while the IPv6 one is skipped when it can't
  (`bind_v6`). `machine update` moves a stopped machine's forwards (`-p`,
  `--remove-port`) but refuses a paused one (`InvalidState`, `UpdateCmd`'s
  `run`, src/cli/machine.rs). Ours: `SMOLVM_PUBLISH_ADDR` is the host's
  `listen.address`; a make's claim probes the IPv4 address before the port
  is given, and the host's published reach probes a machine's port before
  every boot of it but a running resize's (`checkPort`, `reach.ts`),
  answering `Capacity` with no smolvm call where another program holds it.
- Setting `SMOLVM_PUBLISH_ADDR` makes the egress floor strict by default; the
  available modes are `strict`, `metadata` and `off` (`floor_mode`,
  crates/smolvm-network/src/egress.rs), and no per-machine flag weakens strict
  (`with_private_floor`). Strict refuses loopback, link-local, private ranges,
  100.64.0.0/10, multicast and 240.0.0.0/4 (`is_reserved_v4`), fc00::/7 (its
  `0xfc00` test) and ff00::/8 (`is_floored`), but not the host's public
  addresses; every mode refuses the clouds' IPv6 metadata addresses. A flow to
  the gateway (`host.docker.internal`) must also satisfy the policy for
  the host loopback address it reaches (`host_connect_addr`,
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
  still refuses connecting to the answers. Ours: no DNS setting.
- `--auto-ports`, off unless given, publishes each guest port it sees,
  1024 or above, on the same host
  port (src/network/auto_ports.rs), and only the embedded library asks the
  OS for one (`publish_atomic`). Ours: no `--auto-ports`, so smolvm picks no
  port of its own; in `machinePorts` (10000–19999 by default),
  only its box's ephemeral ports are refused (`ephemeralPorts`, which
  `platform/ephemeral-ports.ts` reads and `composition/config.ts` checks;
  `config.test.ts`). A bump
  that has smolvm pick a port another way brings the refusal back.

**Publishing a stopped builder**

- `pack create --from-vm` uses a helper VM with a copy-on-write view
  of the storage disk. Check that the builder never boots, that
  `--include-workspace` adds `/workspace` to the flattened root filesystem,
  and that the pack beside the executable stub still ends in `.smolmachine`
  (src/cli/pack.rs, src/pack_export.rs). Volumes and the layer cache stay
  behind. Check whether the export still drops xattrs, including
  `security.capability` (guest `tar` without `--xattrs`,
  crates/smolvm-agent/src/main.rs).
- `machine create --from` takes the requested sizes, network and ports over
  the pack's defaults (src/machine_spec.rs). A clone must boot with its
  own SSH port and leave the pack usable for the next clone.

**Why things are avoided** (re-check whether the reason still holds)

- Bare VMs: copied-up files gave `Stale file handle` after a cold boot, from
  the root overlay's `index=Y` over a virtiofs lower; the root overlay is now
  `index=off` (`setup_persistent_rootfs`, crates/smolvm-agent/src/main.rs),
  and libkrun numbers each virtio-fs session's nodeids from a random base, so
  an earlier boot's origin handle goes stale rather than naming another file
  (libkrun's src/devices/src/virtio/fs/inode_alloc.rs), untried. Ours:
  machines always run an image.
- `smolvm serve`: a process-global agent rootfs and HOME, forced virtio-net and
  its own egress floor (src/api/handlers/); its exec sessions now stream
  output and stdin and survive a dropped connection (src/api/exec_sessions.rs),
  untried here.
  The embedded engine: exec stdin only as text, one runtime per process
  (src/embedded/), no stability statement. Ours: the CLI.

## Verify

- Unit: `vp test` in `apps/host` (`tests/platform/smolvm/smolvm.test.ts`
  fakes each smolvm call as the tested release answers it, and
  `tests/requirements.test.ts` checks README's floor), then
  `vp run --no-cache ready`. Update a fake only to match
  smolvm's real behaviour at the target.
- On KVM, check that `apps/host/tests/live/smolvm.test.ts` builds and uses
  a stopped builder's pack, and that `.github/smolvm-stop-start.sh` reads
  the same disk marker after a cold start. See AGENTS.md for prerequisites.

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
