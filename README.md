# clankerbox

clankerbox gives people and coding agents persistent development machines. Build a named snapshot once and create as many independent machines from it as the hosts can run.

- Lifecycle: create, start, stop, resize and delete. Stop and start keep the same machine and its disk. Processes may survive or be lost.
- A host runs one runtime: `smolvm` for Linux guests on Linux, `tart` for macOS guests on a Mac, [`boxd`](#boxd) for private Linux machines, or `boat` for Linux sandboxes in a [boat](https://boat.dev/) account.
- Clients talk to one control plane, `clankerbox-server`. Ask for a snapshot by name and keep the machine ID it returns. You don't choose a host or track versions.
- A [snapshot](#named-snapshots) starts from an operator base or another snapshot. A private builder runs the requested scripts, then stops. Only a successful save changes what new machines get. Rebuilding or deleting a snapshot never changes existing machines or child snapshots.
- Use the same verified machine session to run commands, transfer files, share terminals and [reach a guest service](#reach-a-service-on-the-machine). No machine needs a published port. To offer ordinary SSH or a browser URL, [publish a guest port](#publish-a-guest-port) explicitly.
- Hosts connect out to the control plane. No host needs an inbound management port. See [Management access](#management-access).

## When something fails

| What fails | What you see |
| --- | --- |
| The control plane is down | Running machines keep running. Machine sessions and forwards disconnect. New requests fail `Unavailable`. A step a host already has runs to its end. |
| The control plane comes back | It checks outstanding work by ID. If the builder still needed a script or environment lost in the restart, the build fails rather than guessing or repeating a script. |
| A host is unreachable | Its machines read `unknown`, phase `waiting`. A resize or held stop that cannot be verified gets `CheckFailed` without scheduling work. An accepted request stays saved, and its wait reads on as through an outage of the control plane, ending `Unavailable` once the host has been unreachable for two minutes; it acts when the host is back. |
| A host restarts | Its VMs stay up. A step it held ends, and the control plane decides afresh from the VM's state. A restart cuts open sessions. An interrupted command may have run. A disconnected host cannot take new requests. A request lost during shutdown may have reached it. A create it held is undone. If a crash leaves an image seed VM behind, smolvm checks for abandoned seeds at its next seed build. Their memory still counts against the host’s budget. |
| A guest cannot be verified | `GuestUnavailable` does not mean the disk is missing. Check the VM assignment (`identity`), [guest and host versions](#updating-existing-machines) (`version`), runtime access (`transport`) or guest startup and space for the update (`not-ready`). A failed start leaves the disk in place. Stop and delete still work without the guest, skipping any hook they cannot verify. |
| A snapshot build fails | The last successful snapshot stays available. Follow the build by operation ID to distinguish its result from the current name. |
| The host fails to make a VM | The control plane removes the VM, retrying on each recheck. The failed machine record expires a day after removal unless you delete it sooner. Use `operation get` with the operation ID for up to seven days after completion. |
| A create fails after the control plane records a successful make | ClankerBox does not automatically remove the VM. Inspect the machine in the operation. A machine in a failed phase can still run and cost money. Stop or delete it explicitly. |
| A host has no room | The control plane looks for a host with access to the source and room for the requested size. It never queues a create. Only a definite capacity refusal before work begins permits another placement. After a terminal capacity failure, free resources and use a fresh request ID. |

Machines stay on the host that made them. [Shared snapshots](#share-snapshots) let another host create new machines, not take over existing ones.

The control plane is one instance over one SQLite file. Back up its state directory: it is the only record of what exists.

**Before upgrading**, check [which existing machines the new host can update](#updating-existing-machines). Back up the state directory first. On startup the server upgrades either of the previous two database formats in place. Older servers won't read the upgraded database. Machines already stopped at upgrade need an explicit start: there's no record of which stops were automatic. Other incompatible formats are refused. If you must replace an incompatible installation, save your work and remove its resources with the old installation first. A new state directory does not import or clean up old resources. Anything left at a provider can still cost money.

The npm packages are `@gjermundgaraba/clankerbox` (the CLI), `@gjermundgaraba/clankerbox-server`, `@gjermundgaraba/clankerbox-host`, and the TypeScript SDK `@gjermundgaraba/clankerbox-sdk`. All four share a version. Upgrade the control plane and hosts together, using matching builds. A control plane refuses a client or host of another `major.minor`. When the initial host read detects a mismatch, `clankerbox hosts` shows `incompatible` and the reason under `PROBLEM`; placement skips that host. With mixed builds of the same `major.minor`, a host can pass that read but refuse operations, leaving work pending.

## Install

The host package includes the guest program for Linux x86-64 and arm64 and macOS arm64. You need Rust to [build the host from source](#build-and-release), not to install the npm packages or run the guest.

Each package needs the Node release in `.node-version` or later. The CLI bundles everything it runs. The [control plane](apps/server/package.json) and [host](apps/host/package.json) bundle the SDK, the host contract and the serving package. npm installs the dependencies listed in each manifest. For the [SDK](#sdk), check the peer dependencies.

```sh
npm install --global @gjermundgaraba/clankerbox          # where you run commands
npm install --global @gjermundgaraba/clankerbox-server   # on one machine
npm install --global @gjermundgaraba/clankerbox-host     # on each host
clankerbox --version
```

Each host needs its runtime, installed by the operator:

| Runtime | Host | Prerequisite |
| --- | --- | --- |
| smolvm | Linux/amd64 with KVM | smolvm 1.37.7 or later, upstream, in a versioned prefix; runs as root |
| tart | Apple Silicon, macOS 26 or later for the base's ASIF disk, checked on 27.2 | Tart 2.42.0 alone, the release a host was qualified on and starts under, as it reads Tart's own VM directories and processes: it refuses any other, a newer one until a clankerbox release qualifies it. Softnet 0.25.0 installed SUID root |
| boxd | A host that can reach the Boxd gRPC service over TLS | [A dedicated organization, a member key and a private base](#boxd) |
| boat | Any host that reaches `boat.dev` and its sandboxes' SSH | A boat account's API key, in a file only the host's user reads, and OpenSSH's `ssh` and `ssh-keygen` |

For smolvm, follow the **Install smolvm** step in [CI](.github/workflows/ci.yml). Use its `SMOLVM_VERSION` and matching SHA-256. Set `RUNNER_TEMP` to a private temporary directory and `SMOLVM_PREFIX` to your versioned prefix. Verify the downloaded installer before running it as root.

smolvm expands each disk template beside its `.zst` file on first use. A host refuses to start on a prefix that holds a template in neither form.

The prefix must carry no POSIX ACL, which it inherits from a parent with a default ACL, as some images set on `/opt`: smolvm's guest kernel can't copy an ACL'd directory of the agent rootfs up into its root, so packing a stopped builder would fail `Not supported`. A host refuses to start on such a prefix, naming a file that carries one; `setfacl -bR <prefix>` strips them.

A box runs one smolvm host. smolvm counts each VM's uid up from the same base in every host's state and names its systemd scope by the VM alone, so a smolvm host holds the abstract unix socket `@clankerbox-smolvm-host` while it runs, ends every connection to it at once, and lets it go on its stop without waiting on anyone. A second one, under any `stateDir`, refuses to start, and `sudo ss -xlp | grep clankerbox-smolvm-host` names the PID that holds it. The kernel frees the name however a host ends, so an old `stateDir` left beside the live one stops nothing. The lock holds between hosts in one network namespace, as an abstract socket belongs to one. Any local process can take the name first, and then keeps every smolvm host on the box from starting until it lets go: the host refuses as it would beside another host, and the same `ss` names that process.

smolvm runs every VM in `smolvm.slice`. Cap it at 97% of physical RAM, once per host, so that VMs that outgrow the RAM budget are killed rather than the host's own services. The host doesn't check for it; `systemctl show smolvm.slice -p MemoryMax` does.

```sh
printf '[Slice]\nMemoryMax=97%%\n' > /etc/systemd/system/smolvm.slice
systemctl daemon-reload
```

A smolvm host never pauses a VM, and smolvm pauses one only when asked or from its `serve` daemon's memory guard, which hosts don't run. A VM something else paused reads `stopped`, and a `start` of it runs `machine start`, which smolvm refuses for a paused VM, so the start fails `Internal` with smolvm's error and boots nothing. This path has not run on any host. Resume such a VM with smolvm itself, or stop it, before asking clankerbox to start it.

Softnet, for Tart: `sudo install -o root -g wheel -m 4755 softnet /usr/local/bin/softnet`.

### Upgrading smolvm

Install the new release into its own prefix, as above, point `runtime.smolvm.prefix` at it and restart the host. Keep the old prefix until its last machine is deleted, since running VMs and their disks still use it. The first create of each base pulls its image again.

## Management access

Clients and hosts both dial the control plane. Keep credentials and sockets out of guests and browsers. A private address, including loopback, does not replace authentication.

**Local socket.** Run both ends as the same OS account. Create a private directory owned by that account (mode `0700`) under trusted parents. Use a socket path resolving to at most 103 bytes. Set `"listen": { "socket": "/run/clankerbox/server.sock" }` on the control plane. Use `{ "socket": "/run/clankerbox/server.sock" }` as the CLI config or as the host's `controlPlane`. Local clients need no token. Hosts still need approval.

**HTTPS.** Set the listener's address, port, TLS certificate and private key (PEM files), and a nonempty file of authorized callers. Paths are relative to the config file. If Node does not already trust the issuing CA, set `NODE_EXTRA_CA_CERTS` on the calling process to the CA file. Use a certificate valid for the name or IP in the caller's URL.

For each client, run this in a private directory:

```sh
umask 077
clankerbox-server token add laptop --callers server.callers > laptop.token
```

Install the callers file on the control plane. Give the token file only to that client. The command prints the token once and appends only the name and token hash to the callers file. To revoke a client, remove its line. Restart the control plane after changing callers. If the file becomes empty the HTTPS listener refuses to start.

## Run a host

For a fresh host, [install the prerequisites](#install) and choose one profile below. With the paths and images shown, change just **`id`** (unique across the fleet) and **`controlPlane.url`**. Use the URL of your [running control plane](#run-the-control-plane), not the example. No inbound port, host certificate or server restart is needed.

### Mac with Tart

Use the logged-in Apple Silicon user, not root. Save this as `~/.clankerbox/host.json` in a new directory (`mkdir -m 700 ~/.clankerbox`). Keep it there: the state path is relative to this file.

```json
{
  "id": "mac-mini-1",
  "controlPlane": { "url": "https://boxes.example.com" },
  "stateDir": "state",
  "bases": {
    "macos": "ghcr.io/cirruslabs/macos-golden-gate-xcode@sha256:d7641b1d985fd53fbac071c663bf249007b9b387e16b7d576144588acb1d93f9"
  },
  "runtime": { "tart": { "binary": "/opt/tart/2.42.0/tart" } }
}
```

Check for macOS 26 or later, a GUI login and Softnet installed setuid root. The host checks the exact Tart release and Perl at startup. Pull the pinned base as that same user. Allow at least 130 GiB for this image (Xcode 27.2 on macOS 27).

```sh
cd ~/.clankerbox
uname -m
sw_vers -productVersion
launchctl print "gui/$(id -u)" >/dev/null
ls -l /usr/local/bin/softnet
/opt/tart/2.42.0/tart pull "$(node -p 'require("./host.json").bases.macos')"
```

### Linux with smolvm

As root on Linux x86-64, save this as `/etc/clankerbox/smolvm-1.json` under a private, root-owned directory. Use a dedicated state path outside home directories.

```json
{
  "id": "smolvm-1",
  "controlPlane": { "url": "https://boxes.example.com" },
  "stateDir": "/srv/clankerbox/smolvm",
  "bases": {
    "ubuntu": "mirror.gcr.io/library/ubuntu@sha256:f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7"
  },
  "runtime": { "smolvm": { "prefix": "/opt/smolvm/1.37.7" } }
}
```

Check for KVM and the [memory cap](#install) before joining. The host checks the runtime version, templates and ACLs at startup, not the slice limit.

```sh
uname -sm
test -c /dev/kvm && test -r /dev/kvm && test -w /dev/kvm || echo "Check KVM access"
systemctl show smolvm.slice -p MemoryMax
```

### Join and approve

1. Check the exact URL and [TLS proxy](#network) first. The first connection can send the host credential **before approval**. Trust the endpoint and keep authorization headers out of logs.
2. Run `clankerbox-host join --config "$HOME/.clankerbox/host.json"` on the Mac or `clankerbox-host join --config /etc/clankerbox/smolvm-1.json` on Linux. Save the printed approval line. It identifies the credential, not a ready runtime.
3. Stop the foreground process with Ctrl-C **before approval**. Start the [Mac service](#mac-service) or [Linux service](#linux-service) with the same account and config, without `join`. Wait for `waiting for authorization` in the host log. Approval can admit work immediately.
4. On the control plane, verify the ID and **all 64 hex digits** against the host over a trusted channel. Run `clankerbox-server host approve ID VERIFIER --config SERVER` locally with the verified values and the running server's config path. Never execute untrusted command text. This trusts the host with workloads and secrets. Never send a bearer token.
5. From a [configured client](#use-the-cli), run `clankerbox hosts --json`. Look for **one entry** with your ID, `state` of `up`, the expected runtime and the base name under `bases`. Check the digest locally; the listing shows names only.

If the host keeps waiting after approval, check the server config path, ID and verifier. A revoked host also gets refused: [restore](#run-the-control-plane) only if you trust the original host and its state. For TLS errors, check the certificate name and the service's CA trust. For protocol errors, check matching releases and [upgrade forwarding](#network).

Normal startup never creates an identity. Keep the same ID, runtime, control plane and OS and provider accounts. Back up the entire host state directory. Don't copy the identity to another host or erase it to resolve a mismatch. To print the command again, stop the host first and repeat `join`. On an approved host, arrange downtime first: a stop cuts sessions and can interrupt steps. Draining alone still allows clones and other work.

### Host settings

- `id` is short and lowercase. Never reuse it for a different host.
- `controlPlane` sets [management access](#management-access). An HTTPS URL may include a mount path but no userinfo, query or fragment.
- `stateDir`, relative to the config, holds the private identity and the runtime's files. Start with mode `0700`, owned by the host account. Keep its `control` directory private (`0700`), including the identity (`0600`) and lock. On boat, create its parent directory before first startup. On smolvm it is at most 52 bytes and outside every home directory, such as `/srv/clankerbox/smolvm`.

  smolvm runs each VM under its own user. It can add search permission to the host state directory (`0701`), its installation prefix and their ancestors. Don't use any of those directories as the private directory for the control plane, its socket or credentials. Keep keys in a separate private directory with mode `0600` on the files.

- `bases` maps names to images. Pin smolvm and Tart images by digest. Use the same digest on hosts offering the same name. The Mac example already has a 140 GB ASIF disk: set `diskGiB` to 130 or more. At 130 the host leaves the disk alone because Tart would treat the rounded size as a shrink.
- `runtime` names the host's one runtime, with its settings: `{ "smolvm": {prefix, archives?} }`, smolvm's install, `{ "tart": {binary, archives?} }`, the `tart` executable of a versioned install, [`boxd`](#boxd), or `{ "boat": {apiKeyFile, api?, environment?} }`, a boat account (see below).
- A smolvm host admits machines up to its RAM budget: physical RAM less smolvm's own reserve for the host, 6% of it, but at least 8 GiB and at most a quarter. That is at most 94% of it, below `smolvm.slice`'s cap of 97% (see Install), which leaves room for each VM's own memory beside its guest's.

- Boat and Boxd resolve relative `apiKeyFile` paths from the directory containing the host config. Before upgrading a Boat host that relies on its working directory, change the path to an absolute one or make it relative to the config.

A boat host drives one boat account:

- `apiKeyFile` names the file holding the account's API key, and `api`, optional, is boat's API, `https://boat.dev/api/v1` by default, and is `https`, or `http` only to a loopback address, as the key rides on every request. `environment`, optional, names the boat environment each create is made in, the account's default unless set. Set it when the key is limited to environments that don't include the default, which boat refuses at each create, `api_key_sandbox_forbidden`. The host waits at most 30 seconds for boat's answer to a read and a minute to a change, and takes a request unanswered by then as one whose answer was lost. Except for snapshot saves and deletes, a 429 whose code doesn't say the account has no room, one with no code included, is waited as its `Retry-After` asks, in seconds or until an HTTP date, at least a second and at most 30, and the request sent again, six sends in all. A save retries only definite rate-limit refusals. Snapshot deletion checks ownership again before each attempt.
- The host labels each sandbox it makes with its `id`, and lists only those, so give each host of an account its own ID. It sends each create under the Idempotency-Key `cbx-<host id>-<instance>`, so no two hosts and no two creates share one. When a create's answer is lost, the host looks for the sandbox by its labels before it sends the create again, under the same key, three sends in all; boat counts a start for a create it refuses because one under its key is still in progress, so on that refusal the host waits for the sandbox to be listed instead of sending the create again. At each check it deletes only the sandboxes the control plane retired there. Its room is the account's limit on active sandboxes and the starts boat counts per minute, hour and day, which `capacity` reads for the whole account, so two hosts of one account each count the other's machines too.
- Set `"bases": { "ubuntu": "my-base@<snapshotId>" }` using the name and `snapshotId` of a ready saved snapshot from `GET /saved-snapshots/{name}`. The provider's default Ubuntu image has no pinned revision. Use a dedicated account. Never replace a saved base in place or reuse a provider name: another writer could replace an image without changing its name.
- The host maps a request to an exact machine type available on the plan. For example, 2 CPUs, 4096 MiB and 80 GiB correspond to boat's `small`. A known mismatch during creation fails before setup, without trying another host. Restart the host to refresh the types reported by `GET /limits`.
- A stopped machine changes type on boat's next start of it, which the resize spends and stops again; one boat starts at its old type is stopped again, and the resize fails `Internal`. A [resume within 10 minutes](https://docs.boat.dev/snapshots/stop#resume-within-10-minutes) can return the same machine without spending a start. Don't count on it. A start whose answer was lost reads the sandbox until it rests and sends its resume again only while boat holds it stopped, three sends in all; a resume of a sandbox that already runs counts no start.
- A make, and a start that boat gives a new machine, wait for boat to copy every file of its snapshot onto the disk (`hydrated`) before the host prepares the guest. boat runs a sandbox before then, and programs started meanwhile have been seen to lose the sockets they made. A clone of a large build, or a start of a machine with a large home, waits for all of it, inside the step's 10 minutes (see below): a make that runs past them fails and its machine is deleted, and a start that does fails with the sandbox left running at boat until the next `start`, which finds it restored, or a `delete`, which waits for the restore to end.
- A build saves the stopped builder's disk as a boat snapshot, `cbx-<instance>`. Check [what boat saves](https://docs.boat.dev/snapshots/whats-saved) before choosing where a build writes files. The host waits up to two hours for `ready` before using the snapshot. A save can continue at boat after that timeout and cost money until deleted. boat keeps snapshots after their sandbox is gone and won't delete one still saving. Never write or reuse a name under `cbx-` yourself: boat deletes by name and cannot check the snapshot ID atomically with the delete. The host checks its reservation, source and any known snapshot ID before deleting. If a save may have started, an absent snapshot alone doesn't clear the reservation: the save can still arrive. Cleanup can stay pending indefinitely. Without the reservation, a confirmed copy still present at boat needs operator attention.
- Use a plan that allows auto-stop to be turned off. The host asks for [no account secrets](https://docs.boat.dev/environments/access#protect-an-existing-sandbox) and disables boat’s [auto-stop](https://docs.boat.dev/long-running-tasks/auto-stop) on create and resume, including resize. It requests [monitoring off](https://docs.boat.dev/data-retention/snapshots-and-monitoring-off#monitoring-off) at creation. A provider failure can still stop a sandbox. Setups and commands reach the guest over SSH from the host, never through boat's API. The host keeps its own SSH key in `stateDir`, in a folder and a file its user alone can read, and refuses to start, saying how to mend it, when it finds either open to its group or others, as OpenSSH refuses such a key at every command.
- Before a new SSH connection or a builder save, the host checks that boat reports both `holdsCreatorLogins` and `monitoring` as false. A running machine can show `failed` instead of ready if the host cannot confirm this. Check the provider. You can still stop or delete the machine, with the usual hold checks. The host skips shutdown hooks if it cannot safely reach the guest.
- Each new connection needs a fresh API read even with a cached SSH key. An API outage can prevent new work and leave cleanup of an interrupted command unconfirmed. Check for partial effects before retrying. These checks cannot prevent services from starting during boot or revoke work inside an existing session.
- The host requires disk retention at creation and again at each stop, including a resize or builder stop. A policy that would erase the disk can therefore leave a stop failed with the machine still running. ClankerBox force never asks boat to discard unsaved work. While a save is pending or being retried, the host reports power as unknown rather than letting a start interrupt the save.
- The host requests [exact stops](https://docs.boat.dev/snapshots/stop#exact-stop) to keep changes even when file size and modification time stay the same. This adds time and applies to later stops and snapshots of that sandbox. Keep work in [saved paths](https://docs.boat.dev/snapshots/whats-saved) such as `/home/user`, not `/tmp`, `/var/tmp`, `/var/cache` or paths excluded by `.boatignore`. Later policy changes can still erase data. A [stopped disk](https://docs.boat.dev/snapshots/stop) can expire after 14 days. An expired machine reads missing; a start won't replace it.
- Boat also exposes the guest’s SSH server on a public address with key-only login. The host needs it for transport. Restrict login keys in images and builds. Boat resets firewall rules on each start.

boat bills each provider call a step makes there, a make, start, stop, delete, resize or publication, so each provider call runs whole, its requests and its polls together. A host stop (see Deploy) cuts the step short as on any runtime, but only once the provider call in flight has ended. The time limit is 10 minutes except for the two-hour save.

### Boxd

Use one host, one private organization, one member and one region. **Only this host may start or change the snapshot sources.** [A Boxd fork](https://docs.boxd.sh/guides/fork.md) copies running processes unless its source is stopped. The host checks before it forks, but Boxd cannot make the fork conditional on that check. Never start, edit or replace a base or published builder from the console or another writer. Keep standby, hibernation, expiry and automations off.

Before creating the base:

- Use a clean organization and member without ambient variables, credentials or integrations. [Isolation doesn't exclude injected environment variables](https://docs.boxd.sh/guides/env-secrets.md). Use a member key, not an organization key that shares machines. Keep the key file readable by the host user alone.
- Require [proxy sign-in](https://docs.boxd.sh/guides/proxy-sign-in.md) by default in the organization. Disable provider SSH. Use isolated, private machines without exposed ports or peer networks.
- Use a dedicated Debian or Ubuntu VM made from a [machine spec](https://docs.boxd.sh/guides/machine-specs.md).

Before handing the base to the host, set each proxy to **On**, not **Org default**. The default protects the base at first boot; explicit sign-in stays with its forks. Check [both idle timers](https://docs.boxd.sh/guides/suspend-resume.md): turning off standby alone can still leave hibernation enabled. For a base with only the default proxy:

```sh
boxd machine proxy set-auth --vm "$base" --auth on
boxd machine config set "$base" auto-suspend.timeout 0
boxd machine config set "$base" auto-hibernate.timeout 0
boxd machine stop "$base"
```

Pin the stopped base by UUID in the host config. A UUID identifies the VM, not a revision of its disk. The host never deletes this base. The IDs below are examples.

```json
{
  "bases": { "ubuntu": "018f1aa6-9265-7a02-8da3-d09dd864fe07" },
  "runtime": {
    "boxd": {
      "apiKeyFile": "boxd-key",
      "organization": "org-example",
      "region": "fra"
    }
  }
}
```

Set `organization` to the key’s exact organization ID, not its display name. Use `fra` or `nyc`. The key path is relative to the config. Choose 1, 2, 4 or 8 CPUs with 4096 MiB per CPU and exactly 100 GiB of disk. A larger machine first boots at the source size, stops, grows and boots again. Services in the image may therefore start twice, once undersized. ClankerBox runs build scripts only at the requested size. The disk cannot grow.

A published snapshot retains the stopped builder instead of taking a Boxd memory snapshot. It occupies a machine slot and incurs storage charges until the name is removed or replaced and its last dependent create finishes. New machines keep independent disks. The host that holds the source must be available to create another machine from it.

Keep the host's state directory with this host, member, organization and region. Keep the member's full regional inventory under 64 MiB including both current and original machine specs. An oversized inventory blocks discovery and cleanup of late forks; the host logs failed inventory reads. Its ownership records distinguish working disks, retained sources and pending deletes. If a fork's reply is lost, the host looks for the original instance; it does not repeat the fork. A missing or ambiguous match isn't permission to adopt or delete a VM. Preserve the records and check the reported instance against the provider before resolving any leftovers.

### Share snapshots

To create machines while the builder's host is offline, configure the same private S3-compatible bucket on each participating host. Use `runtime.smolvm.archives` on Linux/amd64 with smolvm 1.37.7 or `runtime.tart.archives` on Apple Silicon with Tart 2.42.0. Leave `archives` out for local snapshots. This setting affects new builds, not existing snapshots.

For example, set `runtime.smolvm` to:

```json
{
  "prefix": "/opt/smolvm/1.37.7",
  "archives": {
    "endpoint": "https://objects.example.org",
    "region": "garage",
    "bucket": "clankerbox-snapshots",
    "accessKeyIdFile": "storage.id",
    "secretAccessKeyFile": "storage.key",
    "cacheBytes": 21474836480
  }
}
```

- Use an HTTPS origin without a path. Give this installation exclusive use of an unversioned bucket. Each archive contains guest data. Expire abandoned multipart uploads, not completed objects.
- Allow hosts to read, write and delete objects and to list, complete and abort multipart uploads. On AWS, grant `s3:ListBucket` too. Without it, [a missing object returns 403 instead of 404](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html), so a host cannot confirm deletion.
- Keep the two credential files private to the host user. Paths are relative to the host config. The control plane and guests need no bucket credentials.
- A build uploads one archive of the stopped builder and reads it back to verify length and SHA-256 before publication. Allow enough bandwidth for the upload and readback to finish together within two hours. With 16 MiB parts, [S3’s 10,000-part limit](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html) allows an archive of up to 156.25 GiB. Keep the original storage settings and host state until pending uploads and cleanup finish. Losing a save reply doesn't prove the object won't arrive.
- Concurrent creates share one download and verification on first use. Set `cacheBytes` for the largest **cached source**. The host evicts idle sources to stay within budget. Allow separate space for temporary files and machine disks.

**smolvm** caches the verified pack. Extracted smolvm files aren't part of this budget. Don't remove them: stopped machines may still need them.

**Tart** caches a stopped import, not the compressed `.tvm`. Use the same `archives` fields beside `binary`, but size the budget for the expanded VM. The 20 GiB example above is too small for the reference Xcode base. Allow room on the Tart volume for the archive and import together, including on the builder Mac: it imports once to validate the export before publishing. APFS clones can keep blocks allocated after eviction.

Only stopped, standalone macOS ASIF images can be shared. Both Macs need macOS 26 or later, the same Tart release and support for the guest's virtual hardware model. Before retiring the last host on an old release, rebuild shared snapshots on the new release, starting with their parents. Each machine boots from a private clone, never the import. Reuse checks the disk, NVRAM and configuration again but skips download and import. Keep the host's Tart home private and don't start, modify or prune its cached VMs.

## Run the control plane

One process runs from one JSON config file:

```json
{
  "listen": {
    "address": "100.64.0.1",
    "port": 8484,
    "tls": { "cert": "cert.pem", "key": "key.pem" },
    "callers": "server.callers"
  },
  "stateDir": "state",
  "idleStopSeconds": 1800
}
```

- For `listen`, see [Management access](#management-access). For optional public listeners, see [Enable publication](#enable-publication).
- Approval order is placement order. A base build needs a host offering that base and platform. A local snapshot needs its original host. A shared snapshot can supply a machine or child build on any compatible host with access to the same store.
- `idleStopSeconds` sets the [idle interval](#hold-a-machine-through-a-block-of-work) for every working machine. Omit it for 30 minutes. Use a positive whole number of seconds. The control plane saves deadlines in UTC. Downtime counts, so keep the clock accurate. Changing the setting affects new countdowns, not saved deadlines.
- The control plane checks for idle machines at startup and every 30 seconds. It accepts up to 32 stops per check, oldest deadlines first. A backlog or unreachable host can delay a stop. Follow the operation ID in the server log with `clankerbox operation get`. After a failed stop, check the machine: it may still be running and costing money. Retry explicitly.
- `stateDir`, relative to the config, holds the host approvals in `hosts`, `server.db` and the private `server.db.key` used to compare build inputs without storing scripts. Back them up and restore them together. [Restore publications carefully](#enable-publication): an old backup can re-expose a service or forget a retired address. Use a fresh directory for a new installation and reuse it on restart. One process holds it at a time.

On a new installation only, in the server config directory:

```sh
mkdir -m 700 state
(umask 077; set -C; : > state/hosts)
clankerbox-server --config server.json
```

Never recreate a missing approvals file. Restore the matching backup. The server refuses to start if a stored owner is missing. The server reads approvals every second. A failed check or three seconds without a fresh read stops new access and disconnects hosts. Correct the file; hosts retry automatically.

An interrupted edit can leave `hosts.new` or `control/identity.new`. With no writer running, check the published file before removing the temporary one. Never promote the temporary file. A failed sync may mean the edit was published but isn't durable yet. Check the filesystem, then verify the stored result before retrying.

Manage hosts locally with `clankerbox-server host` and `--config server.json`. These changes take effect without a restart.

- `approve ID VERIFIER` adds a host. Repeating approval never restores or resumes one.
- `reorder ID ...` names every non-revoked host in placement order.
- `drain ID` excludes new base builds. Existing machines, clones and child builds from snapshots can still use the host. `resume ID` allows new base builds again.
- `revoke ID` cuts access, not accepted work. It doesn't delete, stop or reassign machines. Hosts with remaining obligations still appear as unreachable. `restore ID VERIFIER` requires the same credential and restores the original host draining. Check it before resuming.

**Upgrading from a host listener.** Stop new requests, finish pending work and back up the complete state on each side. Stop both services. Replace each host's `listen` with `controlPlane` and remove the server's static host list. Retire the old host credentials. Initialize the approvals file once for this cutover, preserving the database and key. Join each original host and approve it locally in the old order before restarting the server, restoring drain settings. A missing owner is a reason to stop and recover it, never to reset the database or approve a substitute.

The control plane exits 130 on SIGINT or SIGTERM and 1 when it fails. It stops at once: a write it began commits whole, it cuts open sessions and held reads as a crash would, and one that comes while it stops reaches no host and answers 503 at once, until the requests the stop cut have ended, milliseconds later, and then meets its connection closed, unanswered. It then closes every connection it still holds, one whose request never finishes arriving included, so no client holds its stop, and a mutation it cut or turned away answers `Unavailable` saying it may have run, and a read `Unavailable`, which a wait reads on through until it is back. A client reads a reverse proxy's 502, 503 or 504 in front of the control plane the same way. The control plane logs a host's ID when it stops answering and when it answers again. If a connection closes before a reply, a request may have run. Follow it by request ID rather than sending a new request. Each line of a machine's or build copy's own work names it, and the step it follows. An answered request, a refusal or a path no route takes included, logs at debug, which `--log-level debug` shows, and a request its client abandons or the stop cuts logs nothing.

## Use the CLI

The client config is `$XDG_CONFIG_HOME/clankerbox/config.json` (`~/.config` when unset), or `--config PATH`:

```json
{
  "url": "https://100.64.0.1:8484",
  "token": "laptop.token"
}
```

For HTTPS, `token` names the client credential file relative to the config. For a local connection, use a socket instead. See [Management access](#management-access).

### Named snapshots

Save this as `web.yaml`. The filename gives the snapshot its name. For a child, use a different filename and replace the first line with `source: {type: snapshot, name: web}`. The parent supplies the platform.

```yaml
source: { type: base, platform: linux, name: ubuntu }
cpu: 2
memoryMiB: 4096
diskGiB: 80
```

To customize either build, add one or both steps to the YAML:

```yaml
build: { script: ./install.sh, timeoutSeconds: 900 }
beforeSnapshot: { script: ./finish.sh, timeoutSeconds: 30 }
```

The client reads each regular file relative to the YAML file. The builder runs `build` first, then `beforeSnapshot` in a fresh process on the same disk. Each has its own deadline, ten minutes by default. Only after both succeed does the host stop the builder for capture. See [writing a build script](#writing-a-build-script).

**Moving from `setup`:** replace `setup` and `setupTimeout` with `build` as above. Neither the CLI nor the SDK’s `readSetup` packs directories anymore. Supply helpers and assets in the base or fetch them in the build. Even if your directory contained only one script, check its relative paths before naming that file: there’s no disposable recipe directory or local copy of the script in the guest. Files left in the account’s home can reach every clone.

To pass values, use `clankerbox snapshot build web.yaml --env TOKEN`. Repeat `--env NAME` to read more variables from your environment. Both scripts get the same values. Don’t put values in the YAML or command line.

```sh
clankerbox snapshot build web.yaml
clankerbox snapshot list
clankerbox snapshot get web
id=$(clankerbox create --snapshot web --cpu 2 --memory-mib 4096 --disk-gib 80 --label app=web)
op=$(clankerbox snapshot build web.yaml --no-wait)
clankerbox operation get "$op" --json
clankerbox operation follow "$op"
clankerbox snapshot delete web
```

Concurrent builds of one name share an operation when they resolve to the same source and request the same resources, scripts, environment and effective deadlines. Different inputs conflict. After publication or failure a fresh request starts a new build. If a build fails with `Capacity`, free up room and use a new request ID. The original ID still identifies the failed build.

Even with `--no-wait`, a build or create may need to find a host first. The control plane spends up to 12.5 seconds on placement, in configured order. If it runs out of time before choosing a host, it refuses the request with `Unavailable`. A shorter client deadline may expire before you get that answer.

**If you lose the reply**, use `clankerbox operation lookup REQUEST_ID --json`. Before sending, `snapshot build`, `create`, `start`, `retry`, `stop`, `resize` and `delete` print a fresh request ID to stderr unless you supply one with `--request-id`. Use a unique, non-secret ID. Each request gets its own receipt even when builds share an operation. A missing receipt doesn't prove nothing ran. Don't resubmit to find out.

- **Accepted:** follow the operation ID, even after a timeout. The result stays available for seven days after completion.
- **Refused:** a recorded lifecycle refusal (`refused`) leaves nothing queued. A `Busy` operation ID names the competing change, not yours. Fix the problem and use a fresh request ID.
- A matching request replays its answer. Changing the action or input, including adding `--force`, gives `Conflict` instead. A receipt expires seven days after refusal or completion. After that even a delayed copy can run as new work. Never buffer a request for later delivery.

For a build, `operation get` and `operation lookup` show the latest known step, the failed step and reason on failure, and outstanding cleanup separately. A timeout or disconnect ends only your wait. If the host loses the report of a script that may have run, check its effects before starting another build.

For a shared snapshot, `clankerbox operation get "$op" --json` and the SDK's `getOperation` can show `transfer` with the phase, bytes done and total. Short transfers may finish between reports. If you see `TransferFailed`, check storage access, compatibility, free space and integrity before trying again. A transfer error never selects a different snapshot or reruns build scripts.

A create copies the snapshot current when accepted, even if a replacement finishes before the machine boots. Ask for at least the memory and disk shown by `snapshot get` for that snapshot. A first build has no usable snapshot until it publishes. A failed replacement leaves the name unchanged. Deleting the name prevents an outstanding build from publishing and frees the name for reuse. A copy already in progress can finish.

Publication is success. Cleanup can take longer and a builder can still cost money while `cleanupPending` is true. On smolvm the pack includes the stopped builder's root filesystem and `/workspace`, not its volumes or layer cache. The host gives smolvm one hour to pack, separate from any upload. Allow room on the host’s state volume for staging and a temporary compressed copy alongside the output. The packing helper can use up to 4 GiB outside the host's RAM budget. The VM that seeds an image counts toward the budget but not the `capacity` report.

### Named machine hooks

Choose hooks independently of the snapshot. For example, two machines cloned from `web` can use different services. Save the following as `api.yaml`:

```yaml
initialize: { argv: [/usr/local/bin/init-workspace], timeoutSeconds: 90 }
start: { argv: [/usr/local/bin/start-api], timeoutSeconds: 30 }
ready: { argv: [/usr/local/bin/check-api], timeoutSeconds: 30 }
beforeStop: { argv: [/usr/local/bin/flush], timeoutSeconds: 30 }
beforeDelete: { argv: [/usr/local/bin/unregister], timeoutSeconds: 15 }
```

```sh
clankerbox hooks save api.yaml
clankerbox hooks get api --json
clankerbox create --snapshot web --cpu 2 --memory-mib 4096 --disk-gib 80 --hooks api
```

The file name without `.yaml` or `.yml` names the set. Each save replaces it. Omit any of `initialize`, `start`, `ready`, `beforeStop` and `beforeDelete`, or save `{}` to clear them all. Give each command an argument vector and a positive whole number of seconds. **Use only non-secret arguments.** Anyone with management access can read them. No build scripts or environment fields belong here.

Omit `--hooks` for a machine without a set. Otherwise the name stays with the machine, even if you replace or delete the snapshot. The control plane selects the whole set when it commits the first make or a start from stopped. A later edit changes neither that boot’s startup and shutdown commands nor its disk. Starting an already running machine doesn't pick up edits. The next resume does.

#### Startup and repair

On a new machine, ClankerBox runs `initialize`, then `start`, then `ready` as `admin` from that account's home. Omitted commands count as successful. Later boots and resumes begin at `start`. Joining a running machine runs nothing. Put any waiting inside the command's deadline: ClankerBox checks its exit status once, not the service's ongoing health.

**A usable machine need not be ready.** A failed command skips the rest. Create still prints the machine ID and succeeds. Check `startup` in `get --json` or on the operation's machine: `pending` names the current step, `notReady` names the failed hook and reason, and `ready` means startup finished on a running machine. Files, exec, terminals and forwarding remain available even during those commands. Don't use them to enforce isolation.

```sh
clankerbox get "$id" --json
clankerbox exec "$id" --user admin -- /usr/local/bin/diagnose
clankerbox retry "$id" --env TOKEN
```

Retry continues from the first unsuccessful command on that boot. If only `ready` failed, it won't restart services. A launcher exit status doesn't prove the script ran. After a timeout or an unconfirmed result, check for partial work or surviving processes before retrying. Make each command safe to repeat. Retry never wakes a machine.

A failed `initialize` blocks startup even after a reboot. Fix the disk and retry, or save a corrected initializer and stop/start to select it before retrying. Removing it doesn't clear the failure: restore the command and select it on a new boot. After successful initialization, editing the set cannot trigger it again.

Pass `--env NAME` once per variable to create, start, hold, resize or retry. A hold passes the values only to a start. A running resize uses the same input for the old boot's cleanup and the new boot's startup. If the control plane loses supplied values before the host accepts a startup command, that command won't run with missing inputs. Retry with fresh values. `CLANKERMUX_SOCKET` is reserved on these requests, including a resize while stopped.

**Migrating from disk startup:** ClankerBox no longer runs `/etc/clankerbox/start`, even without a hook set. Select the set when creating the machine. Move service startup to its `start` command, adjust permissions and use `sudo` for work that needs root.

#### Starting a service

Before `start`, the guest checks or starts the bundled Clankermux supervisor for `admin`. Even a start command that doesn't use terminals won't run if the supervisor is incompatible or can't start. All three commands receive its socket path. A `ready` check can run without a supervisor. A resume may keep live processes, so have the script look for its service before launching another. For example, with `jq` installed:

```sh
#!/bin/sh -e
mux=/var/lib/clankerbox/clankermux
sessions=$("$mux" --json list)
case $(printf '%s' "$sessions" | jq -r '
  [.[] | select(.label == "project-api" and (.status == "running" or .status == "draining"))]
  | if length == 0 then "start"
    elif length == 1 and .[0].status == "running" and .[0].pid then "reuse"
    else "ambiguous" end') in
  start) exec "$mux" create --label project-api --cwd /srv -- /srv/api ;;
  reuse) exit 0 ;;
  *) exit 1 ;;
esac
```

Run the service in the foreground inside the PTY. Let `ready` check its endpoint. Labels aren't unique and a restored screen isn't a live process. This is a native labelled terminal, not an SDK run command: inspect by UUID and end it with the native CLI's `end -s UUID`. Keep secrets out of terminal output, which persists.

#### Shutdown

For a running machine, the host closes sessions and tries the selected command as root in the verified guest:

- A stop, including the stop for a running resize, uses `beforeStop`.
- Deleting a running machine uses only `beforeDelete`. Deleting a stopped machine runs nothing. Put work needed in both cases in both commands.
- Builders and failed creates being undone run neither. The host no longer looks for stop or delete scripts on the disk. Remove the old `hookTimeout` from server config.

For example, `clankerbox stop "$id" --env TOKEN` passes the value from this caller only. The same flag works with `resize` and `delete`. No values carry over from a build or a previous request. If the control plane restarts before the host accepts the step, the command can run without those values. A command that needs them should check first.

**Success describes the machine, not delivery of the command.** The host never wakes a guest to run cleanup. A missing guest, failure or timeout doesn’t veto the VM action. The host asks the guest to end a cut command and its descendants over a separate verified connection. It warns about known failures without logging command output. A lost report can mean the command ran. Recovery can retry the VM action, not the ambiguous command. Allow for a skipped or interrupted command and for a new request to run it again.

A save prints a request ID to stderr unless you give one with `--request-id`. If the reply is lost, use `clankerbox operation lookup REQUEST_ID --json`. For seven days, the receipt tells you which name you saved, not what's current. Repeating an accepted save with that ID and input returns the receipt without overwriting later edits. A delayed first delivery can still win: the last write to commit takes effect. A missing receipt doesn't rule out a pending or expired write.

### Work on a machine

The machine keeps its disk when you stop it. Use `exec` to run a command or [start a terminal](#shared-terminals) to reconnect later.

```sh
clankerbox machines --label app=web
clankerbox get "$id"
clankerbox exec "$id" --user admin -- uptime
clankerbox file upload "$id" ./input.bin /tmp/input.bin --user admin
clankerbox file download "$id" /tmp/input.bin ./copy.bin --user admin
clankerbox stop "$id"
clankerbox resize "$id" --cpu 4 --memory-mib 8192 --disk-gib 80
clankerbox start "$id"
clankerbox delete "$id"
clankerbox hosts
clankerbox capacity
```

`clankerbox COMMAND --help` shows each command’s flags.

- Supply all three resources explicitly. A resize can grow CPU, memory or disk but cannot shrink any of them. Asking for the current sizes succeeds without stopping or starting the machine, interrupting sessions or running hooks.
- Even with `--no-wait`, a resize checks the machine and its sizes first. A stop checks the power state first if someone holds the machine. If the check can't confirm the answer, `CheckFailed` means nothing was scheduled. Check the host and use a new request ID. On Tart, a running VM can keep its ASIF disk open. ClankerBox can use the last confirmed capacity unless a resize may have changed it. In that case, stop the machine before resizing so Tart can measure the disk.
- A lifecycle command waits for its own operation, including across a short restart of the control plane. With `--no-wait` it prints the operation ID instead. Use `clankerbox operation follow "$op" --json` for the result, including `machine.id`. Use `get` for the machine's current state, which may have changed since the operation finished.
- Only one lifecycle change can run on a machine. A competing change gets `Busy`, even if identical or forced. Follow the active operation if named, otherwise inspect the machine. The control plane checks every machine every 30 s: one its runtime stopped while asked to run rests `failed` until you request a `start` (see SDK), and one that runs while asked to stay stopped is stopped again once free of holds.
- A `resize` of a boat machine changes its type, which spends a start (see Run a host). A running machine's stop for a resize closes its sessions and runs its stop hook, its start counts in `boots`, and one that finds no room rests `failed` with `Capacity`. smolvm grows the guest's filesystem at the next boot, boat gives the disk of the type, and on a Mac the base's Tart guest agent grows APFS at the next boot. Only a confirmed stop for the resize lets it restart the machine. If the host restarts and loses the result, the control plane reads back the allocation. Matching sizes can confirm a stopped machine's resize, but can't prove why a running machine stopped. In that case the resize fails without a restart. A start checks the actual allocation before admitting the machine. If the allocation is unreadable after a failed or interrupted resize, `get` shows the last known sizes. Admission and `capacity` count the higher RAM request for a running machine until the control plane confirms the allocation.
- A machine's delete that fails runs again at the next check.
- A machine can read `waiting` because its host can't tell whether the VM is running, even when the host answers. A machine change or build can take hours. Its wait ends `Unavailable` after two minutes without a usable reply from the control plane or the host it needs. The operation stays saved. Follow its ID when the connection returns.
- `file upload` and `file download` copy one regular file. Give an absolute guest path and an existing parent directory. Use `--user` to select a guest account instead of root. Reads follow symlinks. A destination cannot be a symlink.
  - **Replacing a file changes its permissions.** A copy goes to a private file in the destination directory, then replaces the name in one rename. You need room for both files and permission to rename there. The new file belongs to the writing account, without the old execute bit. Other hard links still refer to the old contents.
  - A cut upload can leave the old file or the complete new one. Check before retrying. A crash can leave a private temporary file.
  - Use `-` as the local download path for raw stdout. Check the exit status before using the result: a pipe can receive a prefix on failure. Upload from a file, not stdin, since a pipe can end without telling the CLI the producer failed.
- `exec` runs a program directly, as root unless you name a guest account with `--user`. Use `--cwd` to choose a directory and `-- sh -c '…'` for shell syntax. Pass secrets on stdin with `--stdin` or use `--env NAME` to read a local variable. A value in `--env NAME=VALUE` is visible on your command line.
  - Without `--stdin`, the command sees EOF. stdout and stderr carry the original bytes separately. The CLI exits with the command's code, 128 plus its signal, or 124 on timeout. To distinguish a timeout from a program that exits 124, use `--json`. Expect one line per `Stdout` or `Stderr` event with base64 `data`, then a final status or error. If stdout stays blocked through the timeout and the 30 s cleanup and reply allowance, the CLI exits 1 without waiting for that last line.
  - A timeout, cancellation or lost session tells the guest to end unfinished work. A silent connection loss can take over a minute to detect and clean up. A disconnect isn't confirmation. On `TimedOut` with `confirmed: false`, the guest couldn't confirm cleanup either.
  - The guest tracks the direct child, its descendants and processes carrying a random `CLANKERBOX_EXEC` mark. After TERM it allows about five seconds before forcing an end. It cuts the grace period short if the process count grows by more than 32. A descendant that strips the mark and loses its parent can escape discovery. A command that exits normally can leave a service running if the service closes the command's pipes.
  - Cleanup needs `/bin/sh`, `awk` and `date`, plus `grep` and `xargs` on Linux or `ps` on macOS.
- `--label` tags a machine on `create`. A machine takes at most 16 labels; a key is a name like a resource's, and a value up to 63 characters. A key that isn't a name is refused `Invalid`, naming it, before anything is sent.

### Hold a machine through a block of work

**Without a hold, your machine stops automatically.** The countdown starts when startup finishes, even if a project hook failed. A hold cancels it. A full interval starts when the last hold ends or expires. If the stop was already accepted, follow the operation named by `Busy`, then acquire again. Starting the same machine resumes its disk. A process may survive a quick restart on Boat. Check before launching it again.

Reading a machine, joining one already running, or leaving a shell open doesn't count as use. Exec, file transfers and forwarded connections can be interrupted. Keep a hold for the whole job, attach a viewer or [hold for a detached command](#keep-the-machine-awake-for-a-command). A stop runs the usual shutdown hooks without reusing environment values from earlier requests.

Run `clankerbox hold "$id"` in the foreground. It starts the existing machine if needed, prints the ID once you can use it and holds it until Ctrl-C. Use `--json` for the machine or `--env NAME` for a startup variable. An unfinished change returns `Busy`. A failed project hook leaves you a running machine to repair, not an automatic retry.

Each caller gets its own hold, even between commands. Closing one doesn't release anyone else's hold. While held, the machine refuses a disruptive stop, resize or delete with `Held`. Start and retry still work. Stopping an already stopped machine or resizing to its current sizes preserves every hold, even with `--force`.

Wait for release or use `--force` with a fresh request ID. **Forced deletion destroys the working disk even if someone is using it.** Force overrides only holds. Accepting a forced change ends all current holds for good, even if the change fails. Losing a hold doesn't guarantee the process stopped.

For a block of work or a viewer, the client renews every 30 seconds. [Command holds](#keep-the-machine-awake-for-a-command) need no renewal. If a renewing client disappears, its hold expires three minutes after the last confirmation by the server. A disconnect can interrupt work before the holder notices. On `HoldLost`, check what ran before acquiring again.

Use `--request-id` to track a possible start with `operation lookup`. Joining a running machine creates no receipt. The request ID never deduplicates your work.

### Reach a service on the machine

If the app listens on the guest’s `127.0.0.1:8080`, run:

```sh
clankerbox forward "$id" 8080 --local 3000
```

Open `http://127.0.0.1:3000` on your computer. Omit `--local` to choose a free port automatically. The printed address (`host` and `port` with `--json`) means the local listener is ready. Each connection dials the guest separately. A refused connection doesn't stop the listener. Ctrl-C or loss of the machine session closes it and its connections.

**Anyone who can reach that local port can use the service.** This can include other users on your computer and web pages. Forward only on a trusted device and keep the app's own access controls. The browser needs no fleet credentials. The forward carries TCP bytes unchanged, including HTTP headers and WebSocket upgrades. If you run your own SSH server in the guest, you can forward port 22 the same way. Configure logins and verify the server key yourself.

### Publish a guest port

**This makes the whole guest loopback port public.** Anyone who can reach the address can send bytes without fleet credentials, including to a different program that takes over the port later. Secure the service first. For private access, keep using [forwarding](#reach-a-service-on-the-machine) behind your own authorization check. A random URL isn't access control.

After an operator [enables publication](#enable-publication), choose one mode per command:

```sh
clankerbox publish "$id" 22 --tcp
# machines.example.com:20000
ssh -p 20000 user@machines.example.com

clankerbox publish "$id" 5173 --http
# https://<endpoint-id>.guest.example/
clankerbox endpoints "$id" --json
clankerbox unpublish "$endpoint_id"
```

- TCP carries bytes unchanged. Run and secure your own SSH server, configure guest login keys and verify its host key independently. ClankerBox doesn't authenticate visitors or add encryption to raw TCP.
- HTTPS terminates TLS and forwards HTTP/1.1 to the selected port, including WebSocket upgrades. The TLS server name selects the guest, not the HTTP Host header. The client controls every header and can even send non-HTTP bytes. Don't expose private virtual hosts or trust loopback or forwarded headers. Configure the app for the public HTTPS origin and WSS URL. For Vite, allow the exact name in `server.allowedHosts`.
- Repeat publication to recover the address. A restart or stop/start keeps it, not open connections. Visitors **don't wake or hold** a machine. Idle stop can interrupt even an active SSH session or WebSocket. [Hold the machine](#hold-a-machine-through-a-block-of-work) separately when needed. If the machine or service isn't ready, reconnect after it's running.
- If a reply is lost, keep the port secured. An empty list doesn't rule out late delivery. Unpublish by endpoint ID to withdraw the route and disconnect clients. An accepted machine delete does the same for all its endpoints. Already dispatched work may continue. Republishing gets a new ID and address.

The SDK equivalents are `client.publishEndpoint({ id, guestPort: 22, mode: "tcp" })`, `client.listEndpoints({ id })` and `client.unpublishEndpoint({ endpointId })`. The CLI prints the address or, with `--json`, the endpoint including `endpointId`. Listing returns an array under `endpoints`.

### Shared terminals

Use `terminal run` instead of `exec` when a program should keep running after you disconnect. It runs in a PTY, so stdout and stderr share one stream and the terminal can echo input. A relative `--cwd` starts from the account’s home directory. Keep the machine ID, account (root by default) and terminal ID. By default, a terminal takes no hold. No hold preserves a process across a reboot.

```sh
term=$(clankerbox terminal run "$id" --user admin -- sh -c 'read line; echo "got $line"; exit 17')
clankerbox terminal inspect "$id" "$term" --user admin
clankerbox terminal send "$id" "$term" 'hello
' --user admin
clankerbox terminal follow "$id" "$term" --user admin --timeout-ms 5000
```

`send` adds no newline. `follow` returns JSON with base64 `data` and, when known, an `exit` code or signal. Pass `next` as `--after` on the next call. Each reader has its own cursor. By default you get an immediate answer; `--timeout-ms` waits for completion, not new output. `terminal stop` requests termination. Use `follow` to confirm it.

- **This is a tail, not pages.** You get at most the newest 65,536 bytes since the offset. `gap` counts skipped bytes before `start`. A gap doesn't imply a damaged log. `incomplete` means output may be missing, and `unsaved` means the result won't survive a Clankermux restart.
- The live screen expires shortly after exit. Even if `inspect` can no longer find it, `follow` can still read a saved result. A missing result is unknown. Don't automatically repeat a launch or input after losing the reply: it may have run, even if you never received an ID.
- **Output can include secrets.** Clankermux keeps the full raw log and exit record on the machine, with no automatic expiration. Monitor disk usage. Once a terminal is finished, the account can remove its `<id>.log` in `/var/lib/clankerbox/terminals-<uid>/log` to free space while keeping the saved exit. Removing `<id>.exit` too loses that result once the session is gone.

#### Keep the machine awake for a command

```sh
term=$(clankerbox terminal run "$id" --user admin --keep-awake -- make test)
clankerbox terminal follow "$id" "$term" --user admin --timeout-ms 5000
```

Use `--keep-awake` on an already running machine. It doesn't wake the machine or wait for startup. A pending change, including startup, gives `Busy`. You can still run a repair command after startup fails.

The [hold](#hold-a-machine-through-a-block-of-work) lasts until the launched process exits, even if you close every viewer, disconnect the client or restart the control plane. A hung command still counts. A shell holds until the shell exits, not until its last background job ends or the PTY finishes draining. Other holds are independent. The control plane keeps the hold if the guest is unreachable and checks again when it can. A forced change can revoke protection without cancelling the command, even just before it starts.

A host accepts up to 16 simultaneous client sessions across its machines. An extra session can fail with `Unavailable` until another closes. The control plane checks held commands separately, up to eight at once per host. When others are waiting, active observers yield their slots every five seconds. Release after exit can take several turns plus connection time. Each active check uses a guest connection and worker.

Allow up to two minutes to launch. The guest starts a waiting launcher and the control plane verifies its process before the client sends your command. `inspect` shows the launcher’s argv even after the program replaces it. A rejected hold or invalid working directory fails the launch. Once dispatched, a missing program produces exit 127 and other execution failures produce 126. Check the diagnostic in `follow`: programs can also return those codes. Use a shebang or invoke `sh script` explicitly for shell scripts without one. If dispatch is uncertain, inspect or follow the reported terminal ID instead of repeating the command.

### Writing a build script

Each script runs as `admin` in that account’s home on a private builder. Setting `HOME` changes the variable, not the working directory. Use a shebang to choose an interpreter, otherwise the guest uses `/bin/sh`. On macOS the interpreter must accept a non-seekable pipe.

ClankerBox keeps scripts and supplied values in memory, not in logs or the snapshot. It keeps keyed fingerprints for matching requests. It discards script output even on failure because it can contain secrets. A script can still write credentials to disk or send them elsewhere. Use only trusted commands and images.

Keep `/var/lib/clankerbox` for the host. Only a new disk gets a new identity. The host can [update the guest, terminal launcher and Clankermux executables](#updating-existing-machines) in place. Each connection uses the runtime’s private VM agent or Boat’s pinned SSH session. The host checks the disk’s machine ID, instance and guest version on that connection before sending work. This catches misdirected commands, not a malicious guest administrator. The guest program listens on no port. A new disk gets fresh entropy. If the image contains SSH host keys, preparation replaces them with a new Ed25519 key so clones don’t share a private key.

Before running build scripts, clankerbox prepares the guest as root:

- on smolvm, Boxd and boat, it installs `sudo`, `perl` and `libnss-myhostname` with `apt-get`, creates `admin` where the image lacks it, and disables SSH root login where sshd is present. An image without `apt-get` is refused: build on a Debian or Ubuntu image;
- on Tart, whose bases ship `admin`, it sets the clock and resolvers after verification on each boot (see Run a host);
- it gives `admin` passwordless `sudo`.

A script that needs root uses `sudo`. To reset private disk state on each new clone, install `/etc/clankerbox/new-identity`. This runs as root during mandatory preparation, before access, with a 60-second limit and no caller inputs. Failure undoes the create. Use [named hooks](#named-machine-hooks) instead for project setup and services that you want to diagnose on a running machine.

Keep credentials out of the disk: every machine and child snapshot gets a copy.

## Deploy

For a versioned deployment, use a separate prefix instead of the default [global install](#install). Put its `bin` first on your `PATH` before joining. VMs never reference the prefix, so a release can replace it while machines run.

```sh
npm install --global --prefix /opt/clankerbox/<version> @gjermundgaraba/clankerbox-host@<version>
```

The host exits 130 on SIGINT or SIGTERM and 1 on failure.

### Linux service

For smolvm, run these checks as root in the shell where you joined. Use the two absolute paths they print in `ExecStart` in place of the examples. This keeps the same Node and host even if systemd has a different `PATH`.

```sh
command -v node
command -v clankerbox-host
```

Save as `/etc/systemd/system/clankerbox-host.service`. Keep the same CA trust as [during join](#join-and-approve). For example, for a private CA add `Environment=NODE_EXTRA_CA_CERTS=/etc/clankerbox/ca.pem` under `[Service]` with the actual path.

```ini
[Unit]
Description=clankerbox host (smolvm)
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
ExecStart=/usr/bin/node /usr/local/bin/clankerbox-host --config /etc/clankerbox/smolvm-1.json
KillMode=mixed
TimeoutStopSec=300
SuccessExitStatus=130
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```sh
systemctl daemon-reload
systemctl enable --now clankerbox-host.service
journalctl -u clankerbox-host.service -n 20
```

VMs run in their own scopes, so restarting the unit leaves them running. `KillMode=mixed` sends a stop's SIGTERM to the host alone. The host cuts each step in flight, but lets a smolvm stop it has begun finish, as a SIGTERM to that smolvm call would leave it half done. The host closes each session and waits up to 15 s for the guest to confirm cleanup. It logs a warning if it cannot confirm, then goes on. Ending the runtime connection can take extra time. A host closes its outbound connection on shutdown. `TimeoutStopSec=300` bounds that wait, with room for smolvm's longest stop; systemd then kills what is left.

**boat** runs in the same kind of unit, `KillMode=mixed` included, as any user that owns its `stateDir` and reads its key file, with `TimeoutStopSec=660`. A stop closes sessions as on smolvm, but waits for each provider call in flight, a sweep's deletes included, which runs whole for up to 10 minutes (see Run a host), so `TimeoutStopSec` must be above that. A host systemd kills mid-step leaves the step's calls to the provider part done, and once the host is back the control plane decides that step afresh, as after any host restart.

A boat host reads its account's limits before it serves anything. While its provider doesn't answer, it serves nothing and logs nothing: it sends the read six times, each bounded at 30 seconds, and exits 1 after about 3 minutes, saying it couldn't read the account's limits; one the provider refuses outright exits at once. `Restart=on-failure` starts it again 5 s later, until the provider answers. Its machines run on at the provider meanwhile, and read `unknown` on the control plane, as a host that is down leaves them.

A host's log holds one info line for each step it ends, done, cancelled or failed with its error's first line, annotated with its `operation`, its `step` and its machine or snapshot; an error for a step that died, with its cause; a warning for what a host went on past, such as a leftover it couldn't remove; and no line for a request it answered: the control plane reads and polls each host every few seconds. A request that answers `Internal`, or fails as no declared error does, logs an error with its cause; any other answer, `Unavailable` and a 404 for a path that names no action included, logs at debug; one cut short, by its caller or by the host's stop, logs nothing. `--log-level debug` on `ExecStart` logs every response too, with its method, path and status.

**The control plane** runs in the same kind of unit, as any user that owns its `stateDir`, with `ExecStart=/usr/bin/node /usr/local/bin/clankerbox-server --config /etc/clankerbox/server.json` and your actual Node and server paths. It runs no VMs and can share a box with a host, or run on a separate machine. Keep a backup of its `stateDir`: with the file gone, the VMs run on with nothing that knows them.

**Boat host state.** Stop the old host before upgrading. Keep the same host ID, boat account and `stateDir`. Back up and restore the complete directory with the host stopped. On first use, the host copies any surviving retirement keys from `boat/tombstones.json` into `boat/boat.db`, leaving the old file intact. Only the database is authoritative afterward. Don't downgrade or mix backups. A nonempty development `boat/saves` directory, a different host ID in the database or a missing database after initialization stops startup. Keep the files intact rather than resetting state.

**Leftovers at a provider.** A boat host keeps one key per deleted instance permanently. After its first retirement it continues listing its own sandboxes, deleting late arrivals even after a restart. A failed delete can keep billing until a sweep succeeds. Look for `sweep: couldn't delete machine` and then `sweep: deleted` in the host log.

A wiped directory, a second control plane or a backup older than the resources can leave billed resources no sweep can identify. Find them by the host's mark. The host labels each sandbox `cbx-host=<host id>` and `cbx-instance=<instance>`, and names each snapshot `cbx-<instance>`. One whose instance no row holds is a leftover. The rows' instances are in the store, which the control plane holds locked while it runs, so stop it first:

```sh
sqlite3 -readonly <stateDir>/server.db 'SELECT instance FROM machines UNION SELECT instance FROM copies'
```

Start the control plane again, and delete each leftover in the provider's console or API. Don't delete a marked resource the query lists.

### Mac service

Use a LaunchAgent in the same GUI login as [the Tart profile](#mac-with-tart). Create the agent once from the shell where you joined, using the npm install above. This saves absolute paths; update them if you move Node or the host. The example uses the default Tart home and Node's default CA bundle, not the macOS Keychain. If you rely on `TART_HOME`, `NODE_EXTRA_CA_CERTS` or `NODE_USE_SYSTEM_CA`, set the same values under `EnvironmentVariables` before loading.

```sh
(
  set -eu
  mkdir -p "$HOME/Library/LaunchAgents"
  agent="$HOME/Library/LaunchAgents/io.clankerbox.host.plist"
  test ! -e "$agent"
  plutil -create xml1 "$agent"
  plutil -insert Label -string io.clankerbox.host "$agent"
  plutil -insert ProgramArguments -array "$agent"
  plutil -insert ProgramArguments.0 -string "$(command -v node)" "$agent"
  plutil -insert ProgramArguments.1 -string "$(command -v clankerbox-host)" "$agent"
  plutil -insert ProgramArguments.2 -string --config "$agent"
  plutil -insert ProgramArguments.3 -string "$HOME/.clankerbox/host.json" "$agent"
  plutil -insert KeepAlive -json '{"SuccessfulExit":false}' "$agent"
  plutil -insert ExitTimeOut -integer 60 "$agent"
  plutil -insert StandardOutPath -string "$HOME/.clankerbox/host.log" "$agent"
  plutil -insert StandardErrorPath -string "$HOME/.clankerbox/host.log" "$agent"
  plutil -lint "$agent"
)
```

```sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/io.clankerbox.host.plist"
tail -n 20 "$HOME/.clankerbox/host.log"
```

Stop with `launchctl bootout "gui/$(id -u)/io.clankerbox.host"`. A stop's SIGTERM ends the host once each `tart stop` it has begun has finished, a guest's shutdown taking about 6 s on a Mac, which the host bounds at 70 s. `ExitTimeOut` gives it that time, up to 60 s, the most launchd gives a LaunchAgent on macOS 27.2, which shows a larger value as 60: past it, or past launchd's default of 5 s, launchd kills the host mid-step, so the step's report is lost and the control plane decides it afresh once the host is back. A stop closes sessions as on smolvm, alongside the `tart` commands it waits for. launchd's SIGTERM reaches the host alone, and once it exits, what is left of its process group, its `tart exec`s among them, measured on macOS 27.2 with a job of that shape. Each boot of a machine, as the host makes or starts it, ends with the host setting the guest's clock to its own with `sudo date`, and naming the public resolvers `1.1.1.1` and `9.9.9.9` on each of the guest's network services that names none, as Softnet blocks the gateway's resolver the guest gets by DHCP. A new start request repeats these steps after a preparation failure. Joining a prepared running machine skips them. A machine from the base boots about two weeks behind. A service whose resolvers a build or a user set keeps them; machines from a snapshot keep the guest's. The clock keeps macOS's own time server, `time.apple.com`. Pull each base with `tart pull` as that user before its first build. Apple allows two running macOS VMs on a Mac, whoever runs them, so a Tart host counts toward them each of its machines that runs and every other `tart run` process `ps` shows on the Mac, in any Tart home: one of the host's own `tart`, whatever its file is named, or of an executable named `tart`, run through a link of any name too. `capacity` and each boot count the operator's own VMs too, and a Linux VM a Tart runs as well. `ps` shows the arguments of every user's processes, root's and the system's among them on macOS 27.2. A run it can't tell from `ps` isn't counted: one of another Tart home through a copy of Tart's executable under another name, or through some paths that hold a space, as `ps` joins a process's arguments with spaces. Nor is a macOS VM another program runs. A limit caught before cloning returns `Capacity`. If the Mac refuses a boot after cloning a shared snapshot, the create fails `Internal` instead of starting again elsewhere. Free a slot and retry with a fresh request ID. Other boots refused at the limit return `Capacity`. The host reads each machine as Tart does, from its VM's directory in the Tart home and the lock a `tart run` holds on the VM's `config.json`, which it reads with macOS's `/usr/bin/perl`, so a host refuses to start, naming it, where that Perl doesn't run, and from the VM's launchd job, never with `tart list`, so a read takes as long however many VMs and snapshots the home holds. A machine runs while its job starts or runs it or any process holds that lock, so one you stop and then `tart run` yourself, under any name, say to see its screen, reads running: the control plane's next check, which finds a machine asked to be stopped running, shuts it down, as a stop does.

### Network

For [management access](#management-access) over HTTPS, allow the following connections. A local socket needs no network port.

| From | To | Port | For |
| --- | --- | --- | --- |
| Clients | The control plane | its `listen.port` | every command |
| Each host | The control plane | its `listen.port` | steps, reads and sessions |

A proxy terminating TLS is trusted with credentials and workloads. Protect its upstream and keep authorization headers and bodies out of logs. Don't add `Origin`: management routes reject browser requests. Forward HTTP/1.1 `Connection: Upgrade` and `Upgrade: clankerbox-host` for `GET /connect` and `Upgrade: clankerbox-session` for `POST /session` after stripping any mount prefix. Preserve the host and version headers. Pass bytes both ways without buffering and allow long-lived connections. A machine session gives operator access, not read-only terminal access.

### Enable publication

Off by default. Add either or both entries under `publish` in the control plane config. The example binds only to loopback for a separate TCP load balancer. Never expose the management listener, credentials or TLS keys through these routes.

```json
{
  "publish": {
    "tcp": {
      "address": "127.0.0.1",
      "host": "machines.example.com",
      "firstPort": 20000,
      "lastPort": 29999
    },
    "http": {
      "address": "127.0.0.1",
      "port": 8443,
      "domain": "guest.example",
      "cert": "guest.pem",
      "key": "guest.key"
    }
  }
}
```

- Point the TCP hostname at the edge and route each reserved port unchanged. Reserve the port numbers exclusively, even across bind addresses. Keep management, HTTPS and OS ephemeral ports outside the range. **Retired ports are never reused**: an old TCP client can't identify its intended guest. This example allows 10,000 new TCP publications over the installation's lifetime. Extend the range upward before exhaustion. A bind failure doesn't skip or replace a port.
- Point wildcard DNS (`*.guest.example`) at the edge. Pass TLS from public port 443 to the HTTP publication listener without terminating it or adding headers. Supply a matching wildcard certificate and private key, relative to the config file. Use a different registrable domain from management, trusted apps and login cookies. Guest names have separate origins but share a site. Siblings can set parent-domain cookies. Use host-only `__Host-` cookies and verify origins; SameSite alone doesn't isolate siblings.
- Protect listeners against floods. Published connections share one machine session per active machine, competing with private sessions for host capacity. Excess connections can fail.
- Keep DNS and reserved ports stable. A conflict restoring a listener stops startup. To recover, omit that mode and restart. You can still list disabled publications and remove them by ID. Enabling the mode again restores remaining routes.
- **After state loss or rollback**, leave both modes disabled. Inspect and remove restored publications before using fresh public addresses. A stale backup can restore withdrawn routes or assign a previously used port to a different guest. Never serve it behind the old addresses.

### Updating existing machines

A host can update a supported CBX1 guest from 0.48.0 or later to a newer release. A matching version skips the update. Don't deploy development builds over existing disks: incompatible builds shared version 0.47.0 and can't be distinguished by the greeting. A newer host refuses to update those disks. It also refuses unknown protocols and newer guests. Don't downgrade.

1. Keep the control plane's database and key together and preserve each host's `stateDir`. Check that guest disks have room for the replacement programs alongside the originals. A full disk can block even a session to free space.
2. Deploy matching versions of the control plane, hosts and clients together. Let the old host finish shutting down before starting its replacement. A deployment disconnects sessions, so finish ordinary commands first. You don't need to stop the VMs.
3. Check that `clankerbox hosts` shows the new version. On a running machine, reconnect with a new session. For a live terminal, use `clankerbox terminal inspect` with the same machine ID, terminal ID and account. Leave stopped machines stopped until you need them. Older saved `WrongState` messages can say processes are gone. Check after starting: the runtime may have preserved them.

The updater doesn't scan the fleet or start stopped machines. At the next start the host updates the guest before startup hooks. On a running machine it updates the guest before admitting a new session, without running hooks. The update keeps the disk, identity and keys and never reruns build scripts. Stop and delete hooks, including a stop for resize, can run on a verified older guest without an update.

The updater installs the terminal launcher before publishing the guest. A matching build with a missing launcher refuses `--keep-awake` rather than running without protection. Replacing the Clankermux executable leaves a running supervisor alone, even with no viewers. Only its next launch uses the replacement. The guest requires a Clankermux 0.11.0 supervisor. Matching protocol v2 alone isn't enough.

If an update blocks a session, correct the problem and open a new session explicitly. That won't clear a failed start. If you lost the start reply, check `clankerbox operation lookup REQUEST_ID --json` first. After a recorded failure, request `start` with a new request ID.

## SDK

`@gjermundgaraba/clankerbox-sdk` holds the API's schemas, errors and the client. Use `{ url, token }` for HTTPS, where `token` is a `Redacted` client credential. The Node transport also accepts `{ socket }` with an absolute path. SDK 1.2.3 talks to a control plane of release 1.2.x, which refuses other releases. It runs in Node, through `./node`, not in a browser page: the browser blocks its calls to another origin, as the control plane serves no CORS, and the control plane refuses the rest, which carry `Origin`.

Install `effect` and `@gjermundgaraba/effect-actions` in the [SDK’s peer ranges](packages/sdk/package.json). The root import works without `@effect/platform-node`. Install that peer too for `@gjermundgaraba/clankerbox-sdk/node`.

`NodeClient.session(connection, id)` opens a verified connection for one Effect scope. Share it across commands, file transfers, forwarded connections and terminal viewers within that scope. A session does not keep a machine awake. Stopping, deleting or resizing a running machine cuts the connection. After a disconnect, open a fresh session explicitly: unfinished work may have run and is never replayed.

```ts
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Client,
  newRequestId,
  readSetup,
} from "@gjermundgaraba/clankerbox-sdk";
import * as NodeClient from "@gjermundgaraba/clankerbox-sdk/node";
import { Console, Effect } from "effect";

const connection = { socket: "/run/clankerbox/server.sock" };

const program = Effect.gen(function* () {
  const client = yield* Client.Client;

  const resources = { cpu: 2, memoryMiB: 4096, diskGiB: 80 };
  const requestId = newRequestId();
  yield* Console.log(requestId);
  yield* client.createSnapshot({
    requestId,
    name: "dev",
    source: { type: "base", platform: "linux", name: "ubuntu" },
    ...resources,
    build: { script: yield* readSetup("recipes/dev.sh"), timeoutSeconds: 900 },
    beforeSnapshot: { script: "sync" },
  });

  const { machine } = yield* client.createMachine({
    snapshot: "dev",
    ...resources,
  });

  yield* client.withMachine({ id: machine.id }, (held) =>
    Effect.gen(function* () {
      const session = yield* NodeClient.session(connection, held.id);
      const file = { path: "/tmp/message", user: "admin" };
      yield* NodeClient.writeFile(session, {
        ...file,
        data: new TextEncoder().encode("hello"),
      });
      yield* Console.log(
        new TextDecoder().decode(yield* NodeClient.readFile(session, file))
      );

      const status = yield* NodeClient.exec(session, {
        argv: ["uname", "-s"],
        stdout: (bytes) => Console.log(Buffer.from(bytes).toString("base64")),
        stderr: (bytes) => Console.error(Buffer.from(bytes).toString("base64")),
      });
      yield* Console.log(status);
    })
  );
}).pipe(
  Effect.catchTag("Capacity", (error) =>
    Console.error(`no room: ${error.message}`)
  )
);

program.pipe(
  Effect.provide(NodeClient.layer(connection)),
  Effect.provide(NodeServices.layer),
  Effect.runPromise
);
```

- `withMachine({ id, env, requestId }, use)` [holds the machine](#hold-a-machine-through-a-block-of-work) until the callback's scope closes, even during cleanup. Only `id` is required in the input. It always waits for a start, even with `noWait`. Check `startup` before relying on project services. Use a saved `requestId` to look up a possible start, not to repeat the callback. The lower-level `holdMachine` only reserves use: it doesn't wake the machine or check the VM.
- Every action is a method named and typed as in the contract (`api.ts`), such as `client.stopMachine({ id })` or `client.listHosts()`, its input optional where each of its fields is, and fails with tagged errors (`errors.ts`); `retryable(error)` says whether to try again.
- A typed `Unavailable` (HTTP 503) from the control plane means it refused a mutation before accepting it, or could not complete a read. For effect-actions calls it includes `Retry-After: 1`. The SDK reports `Unavailable` with `readOnly: true`, safe to retry. If the control plane sent a session request to a host but got no usable answer, it returns `Unconfirmed` (HTTP 503 without `Retry-After`). A lost session reply on either hop becomes `Unavailable` with `readOnly: false` in the SDK. The host may already have updated the guest, even though the request carried no user command. Don't retry automatically.
- Pass `force: true` to `stopMachine`, `resizeMachine` or `deleteMachine` to override holds. The client returns a machine operation for each accepted lifecycle change (or `"absent"` when deleting a missing machine). It waits by default, returning the machine at completion under `machine` or failing with the operation’s error. `Client.make({ url, token }, { noWait: true })` skips the wait. A lost reply does not prove a mutation failed. Check the result before requesting more work.
- `machine.boots` counts starts the control plane knows about, including the first and starts after a stop. An increase need not mean a cold boot: boat can resume a live process. An unchanged count can miss a reboot between reads. Check the process itself.
- `machine.unasked` records the last unexpected change and when the control plane found it. If a machine `started` while asked to stay stopped, the control plane stops it again when unheld. Until then a live read shows `running` with `desired: "stopped"` and `WrongState`. A `lost` machine can only be deleted. A machine its runtime `stopped` while asked to run rests `failed` with `WrongState`. Use `start` to keep its disk, not delete and create.
- Save `newRequestId()` before sending if you need recovery after a crash. Use `client.lookupRequest({ requestId })` to recover a save acknowledgement (`savedHooks`), a lifecycle refusal (`refused`) or an operation. Only operations have an `id` for `client.followOperation({ id })`. If omitted, the SDK generates a request ID and includes it in the error if the reply is lost. While a receipt exists, the same request ID with changed input is a `Conflict`, even if the new input would join the same operation.
- Read saved progress even while the host is offline with `client.getOperation({ id })`. Pass `holdSeconds` to wait for completion. If work still needs a host when the hold expires, the control plane checks that host. Retry an unavailable read, not the original mutation. Inspect the current name with `client.getSnapshot({ id: "web" })`. The operation tells you whether your build published, even if a different build has since replaced it.
- `readFile` and `writeFile` take whole files in memory. For larger files, pass a byte stream to `NodeClient.upload(session, { path, user, source })` or consume the stream from `NodeClient.download(session, { path, user })`. A failed source never replaces the destination. Consume a download to the end to confirm success. Stopping early cancels that transfer, not the session.
- `NodeClient.exec(session, options)` accepts an optional byte stream as `stdin`. It waits for each output callback to finish before consuming more. Keep the callbacks interruptible. `timeoutSeconds` includes output draining. The SDK allows another 30 s for cleanup and the reply, then interrupts the operation even if an output callback is stalled.
- The result is `Exited` with `code`, `Signaled` with `signal`, `TimedOut` with `confirmed`, or `NotStarted` with `reason`. If you get `OperationInterrupted` instead, the outcome is unknown. Do not retry blindly.
- Pass `env: { TOKEN: token }` to `createSnapshot`, `createMachine`, `startMachine`, `retryMachine`, `stopMachine`, `resizeMachine` or `deleteMachine`. It belongs to that operation alone.
- To [configure hooks](#named-machine-hooks), use `client.saveHooks({ name: "api", beforeStop: { argv: ["flush"], timeoutSeconds: 30 } })` and `client.getHooks({ id: "api" })`. Pass `hooks: "api"` to `client.createMachine`. The SDK rejects unknown create fields, including `hook` and unrelated metadata, before sending the request. Machine reads show the name, not the commands. Check `machine.startup?._tag` separately from VM state. After diagnosing `notReady`, call `client.retryMachine({ id })`.
- `client.listMachines()` lists every machine and takes `{ labels }` to filter by labels.

### Wake for an authorized connection

To let someone reuse an SSH alias or bookmark after idle stop, point it at **your app**, not a [published port](#publish-a-guest-port). Before taking a hold, authenticate the visitor and check access to that service. Keep the fleet credential in the app. Bind the route to one control plane and the machine ID returned by a successful create. Never retarget it to a replacement.

```ts
yield *
  client.withMachine({ id: route.machineId, idleOnly: true, env }, (machine) =>
    Effect.gen(function* () {
      if (machine.startup?._tag === "notReady") {
        return yield* Effect.fail(machine.startup);
      }

      const session = yield* NodeClient.session(connection, machine.id);
      const tcp = yield* session.connect(route.port);
      yield* relayAuthorizedRequest(route, tcp);
    })
  );
```

Here the app supplies the port and relay. For SSH it can instead run a fixed guest command such as `sshd -i` with `NodeClient.exec`. Keep guest authentication and host key verification. Give visitors only the service stream, never the machine session.

- `idleOnly` joins a running machine or wakes one stopped by the idle timer. A manual stop, even of an already idle-stopped machine, prevents automatic wake. Omit the option for ordinary acquisition, which can undo a manual stop.
- Simultaneous visits wait for the same start and hold independently. Only the winning start uses its caller's fresh environment. [Start the service at boot](#starting-a-service) and check readiness. A running machine doesn't guarantee a listener.
- Recheck access before handing over the stream. Keep the callback open even during quiet SSH or WebSocket use. Cancel on disconnect or withdrawal. An accepted start can still complete. After the last hold ends, the full idle interval applies.

### Connect to a guest port

`session.connect(8080)` opens one connection to the guest’s IPv4 loopback, not a listener. Give each connection its own Effect scope so you can cancel it without closing the session. If you're sharing an app with others, authenticate viewers yourself and relay only that service, never the machine session.

For a small request where the service waits for EOF before replying:

```ts
const tcp = yield * session.connect(8080);
yield * tcp.write(request);
yield * tcp.end;
yield * Stream.runForEach(tcp.output, consume);
yield * tcp.result;
```

For full-duplex protocols, read and write concurrently so neither side stalls waiting for the other to read. `end` finishes sending. The end of `output` means the peer finished sending, not that the connection closed cleanly. Wait for `result` after both directions finish. Even a clean close doesn't confirm what the service did with your bytes.

### Run a detached command without a terminal

Use `NodeClient.runCommand(session, { argv: ["make", "test"] })` to keep working after disconnect without a PTY. It accepts `user`, `cwd` and `env`, gives the program EOF on stdin and merges stdout and stderr. It takes no machine hold. Use `exec` for connected work or `runTerminal` for an interactive program.

Save the machine ID and the returned `{ id, user?, log }`. On a new session to the same machine, pass that reference to `NodeClient.followTerminal(session, ref, { after: 0 })` for the [tail and exit](#shared-terminals). `log` is the path to the full output in the guest. To stop the command, call `NodeClient.stopTerminal(session, ref)` and follow until you see an exit.

If the launch reply is lost, the command may be running without a known ID. Don't retry automatically.

### Attach a viewer

Keep the machine connection in your application. Authenticate each viewer, choose the terminal and grant either `"watch"` or `"interact"` each time they connect. A watcher sees that terminal’s screen, history and metadata, including command arguments. An interactor can also type, paste and resize. Treat that as shell access with the account's privileges.

```ts
const terminal =
  yield *
  NodeClient.runTerminal(session, {
    user: "admin",
    argv: ["/bin/sh"],
  });
const viewer = yield * NodeClient.attachTerminal(session, terminal, "watch");
```

Use `NodeClient.runTerminal(session, { argv: ["make", "test"], keepAwake: true })` for a [command hold](#keep-the-machine-awake-for-a-command). On `TerminalDispatchUnknown`, the error’s `terminal` is the reference to inspect or follow.

Both viewer modes take a separate hold on OPEN, including during startup for diagnosis. Wait for CLOSED before opening again. Drain frames to observe a detach promptly. If you stop reading, close the viewer's scope or it can keep renewing. Losing the hold ends that viewer, not the terminal. A raw session doesn't manage holds for you.

Relay only `viewer.frames` and `viewer.write(frame)`, one binary [Clankermux v2 frame](https://github.com/gjermundgaraba/clankermux/blob/v0.11.0/PROTOCOL.md#attach) at a time in each direction, starting with the viewer's HELLO. Use a matching renderer (`ghostty-vt@1.1.0`); the SDK doesn't render. Close the viewer's Effect scope to detach. To reconnect, attach again with the same terminal reference. Only resume from an incarnation, offset and marker if the renderer still has that screen. A fresh snapshot can show a live terminal.

`inspectTerminal` distinguishes a restored screen (no process) from running and exited. A running screen can lack a PID while output drains. Use `stopTerminal` to request termination and `followTerminal(session, terminal, { after: 0 })` for the [tail and exit](#shared-terminals). The SDK returns bytes directly. These are trusted caller operations. Of them, a viewer may only send `inspect`, and only for its own terminal.

To answer a prompt or a menu without a renderer, read the screen and type:

```ts
const menu =
  yield *
  NodeClient.readTerminal(session, terminal, {
    stillMs: 1000,
    timeoutMs: 10_000,
  });
yield * NodeClient.sendTerminal(session, terminal, { keys: ["down", "enter"] });
```

`readTerminal` returns once there has been no output for `stillMs`, the program exits or `timeoutMs` passes. Without `stillMs` it waits for exit. A program that is slow to start looks still with a blank screen, and one that keeps drawing is never still. After exit you get `exit` and the end of the log with escape sequences removed, so a full-screen program loses its layout. The full log is at the `log` path `runTerminal` returned. `sendTerminal` takes bytes or named [keys](https://github.com/gjermundgaraba/clankermux/blob/v0.11.0/PROTOCOL.md#keys). Prefer keys for arrows, whose bytes depend on the program’s mode. Set `TERM` in `env` for programs that need a terminal description: Clankermux’s default, `xterm-ghostty`, isn’t in Ubuntu’s database.

## Build and release

Run `vp install` to install the workspace dependencies. Install `rustup` before building the host or running the app tests: both build the guest, using the toolchain in `rust-toolchain.toml`. Run `vp run guest` to build just the guest binaries. The first build uses `curl` to fetch the pinned Clankermux releases and verifies their SHA-256 digests. The host bundles them so guests need no download; the Linux terminal binary requires glibc. Packaging all three requires an Apple Silicon Mac. The guest takes its version from the host package at compile time.

Before tagging a release that updates [existing machines](#updating-existing-machines), test it against the oldest supported guest on Linux and macOS. Start a terminal on that release, deploy the candidate and verify the same shell answers fresh input through the renderer. Check the old guest can still run leave hooks. Before changing Clankermux, test both mixed guest and supervisor versions. Before dropping a guest release, document which intermediate host can update it.

To rehearse, run the npm workflow manually on a ref that contains the dispatch safeguard. It packs without publishing, even on a matching tag. Do not dispatch on older tags: GitHub runs their workflow, which can publish.

A pushed version tag publishes. Bump the version of every published package, commit, tag `v<version>`, and push the tag. `.github/workflows/npm.yml` checks that the tag names that version, then publishes each package whose version npm doesn't have yet, through npm trusted publishing. A new package's first version is published by hand with `vp pm publish`, then trusted with `npm trust github <package> --repo <repo> --file npm.yml --allow-publish`, which confirms at a terminal and signs in through the browser.

## License

MIT, see [LICENSE](LICENSE).
