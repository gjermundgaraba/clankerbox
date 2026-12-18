# clankerbox

clankerbox gives people and coding agents persistent development machines. Build a named snapshot once and create as many independent machines from it as the hosts can run.

- Lifecycle: create, start, stop, resize and delete. Stop and start keep the same machine and its disk, not its processes or memory.
- A host runs one runtime: `smolvm` for Linux guests on Linux, `tart` for macOS guests on a Mac, [`boxd`](#boxd) for private Linux machines, or `boat` for Linux sandboxes in a [boat](https://boat.dev/) account.
- Clients talk to one control plane, `clankerbox-server`. Ask for a snapshot by name and keep the machine ID it returns. You don't choose a host or track versions.
- A [snapshot](#named-snapshots) starts from an operator base or another snapshot. A private builder runs any setup, then stops. Only a successful save changes what new machines get. Rebuilding or deleting a snapshot never changes existing machines or child snapshots.
- Each machine exposes only SSH, reported as a `host:port` with the guest's host key. That key is Ed25519: each new machine replaces the image's host keys with one new Ed25519 key. A Linux guest serves only that key, and a macOS guest on Tart all three, since its sshd makes new RSA and ECDSA keys beside it at its first connection.
- Management connections use HTTPS with an operator-issued token or a private local Unix socket. See [Management access](#management-access).

## When something fails

| What fails | What you see |
| --- | --- |
| The control plane is down | Running machines keep running. Open SSH sessions stay up. A new `ssh` fails, since it asks the control plane where the machine is. Every other command fails `Unavailable`. A step a host already has runs to its end. |
| The control plane comes back | It checks outstanding work by ID. If the builder still needed a setup script that was lost in the restart, the build fails rather than guessing or running setup twice. |
| A host is unreachable | Its machines read `unknown`, phase `waiting`. A request on one stays saved, and its wait reads on as through an outage of the control plane, ending `Unavailable` once the host has been unreachable for two minutes; it acts when the host is back. |
| A host restarts | Its VMs stay up. A step it held ends, and the control plane decides afresh from the VM's state. A restart cuts open sessions. An interrupted command may have run. A host that is shutting down refuses new requests before they reach its runtime. A create it held is undone. A smolvm host that starts, or whose create's boot is cut short or fails, removes the VM smolvm runs to seed an image for a machine's first boot when the smolvm call that ran it has ended. |
| A guest cannot be verified | `GuestUnavailable` does not mean the disk is missing. Check the VM assignment (`identity`), guest and host versions (`version`), runtime access (`transport`) or guest startup (`not-ready`). A failed start leaves the disk in place. Stop and delete still work without the guest, skipping any hook they cannot verify. |
| A snapshot build fails | The last successful snapshot stays available. Follow the build by operation ID to distinguish its result from the current name. |
| A create fails | The control plane removes the VM, retrying on each recheck. A failed machine record remains for a day after removal unless you delete it sooner. |
| A host has no room | The control plane looks for a host with access to the source and room for the requested size. It never queues a create. Only a definite capacity refusal before work begins permits another placement. After a terminal capacity failure, free resources and use a fresh request ID. |

Machines stay on the host that made them. [Shared snapshots](#share-snapshots) let another host create new machines, not take over existing ones.

The control plane is one instance over one SQLite file. Back up its state directory: it is the only record of what exists.

**Fresh installations only.** Do not upgrade hosts over existing machines. A disk made without the matching guest program cannot start or run commands through this host. The server refuses an incompatible database without migrating or erasing it. Before replacing an installation, save your work and remove its resources with the old installation. A new state directory does not import or clean up old resources. Anything left at a provider can still cost money.

The npm packages are `@gjermundgaraba/clankerbox` (the CLI), `@gjermundgaraba/clankerbox-server`, `@gjermundgaraba/clankerbox-host`, and the TypeScript SDK `@gjermundgaraba/clankerbox-sdk`. All four share a version, and a control plane refuses a client or host of another `major.minor`, so install matching versions. `clankerbox hosts` shows such a host `incompatible`, with why under `PROBLEM`, as it does one that answers in another contract, and the control plane uses it for nothing: a create passes it over, saying why.

## Install

The host package includes the guest program for Linux x86-64 and arm64 and macOS arm64. Neither the operator nor the guest needs Rust.

Each package needs the Node release in `.node-version` or later. The CLI bundles everything it runs. The control plane and the host bundle the SDK, the host contract and the serving package, and install `effect`, `@effect/platform-node` and `@gjermundgaraba/effect-actions` from npm, plus `xstate` on the control plane and `@aws-sdk/client-s3` on the host. The SDK takes `effect`, `@effect/platform-node` and `@gjermundgaraba/effect-actions` as peers, from the program that uses it.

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

smolvm:

```sh
version=1.37.7
prefix=/opt/smolvm/$version
HOME=$prefix install.sh --version $version --prefix $prefix --no-modify-path
```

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

Choose separately for clients calling the control plane and the control plane calling each host. The caller gets full access to that API. Keep credentials and sockets out of guests and browsers. A private address, including loopback, does not replace authentication.

**Local socket.** Run both ends as the same OS account. Create a private directory owned by that account (mode `0700`). Use a socket path that resolves to at most 103 bytes. Keep the directory under trusted parents. For example, set `"listen": { "socket": "/run/clankerbox/server.sock" }` on the control plane and use `{ "socket": "/run/clankerbox/server.sock" }` as the CLI config. To use a local host, set its own `listen.socket`, give it an explicit `publish.address` for guest SSH and use `{ "id": "smolvm-1", "socket": "/run/clankerbox/host.sock" }` in the control plane's `hosts`. No token or certificate is needed.

**HTTPS.** Set the listener's address, port, TLS certificate and private key (PEM files), and a nonempty file of authorized callers. Paths are relative to the config file. If Node does not already trust the issuing CA, set `NODE_EXTRA_CA_CERTS` on the calling process to the CA file. Use a certificate valid for the name or IP in the caller's URL.

Provision each credential locally, in a private directory. For example, for one client and two hosts:

```sh
umask 077
clankerbox-server token add laptop --kind caller --callers server.callers > laptop.token
clankerbox-server token add control --kind host --callers smolvm.callers > smolvm.token
clankerbox-server token add control --kind host --callers tart.callers > tart.token
```

Install each `.callers` file on its listener and give the corresponding `.token` file only to that caller. The command prints the token once and appends only the name and token hash to the callers file. To revoke a credential, remove its line. Restart the listener after any change. If the file becomes empty the listener refuses to start.

## Run a host

A host process runs one runtime from one JSON config file:

```json
{
  "id": "smolvm-1",
  "listen": {
    "address": "100.64.0.10",
    "port": 8484,
    "tls": { "cert": "cert.pem", "key": "key.pem" },
    "callers": "smolvm.callers"
  },
  "stateDir": "state",
  "bases": {
    "ubuntu": "mirror.gcr.io/library/ubuntu@sha256:f144425ff09be612d6d9ad965196e9cdc23dae1f42110a8a11a3e9a8198759f7"
  },
  "runtime": { "smolvm": { "prefix": "/opt/smolvm/1.37.7" } }
}
```

- `id` is short and lowercase. The control plane's config names the host by it.
- `listen` sets [management access](#management-access). Machines publish SSH on `publish.address`, defaulting to the listener IP. For a socket or wildcard listener, set `publish.address` to an IP clients can reach, not `0.0.0.0` or `::`.
- `stateDir`, relative to the config, holds the runtime's files. On smolvm it is at most 52 bytes and outside every home directory, such as `/srv/clankerbox/smolvm`.
- `bases` maps names clients ask for to images. On smolvm and Tart, pin them by digest. Use the same digest on hosts offering the same base name. The reference images are smolvm's `ubuntu` above and Tart's `macos`, `ghcr.io/cirruslabs/macos-golden-gate-xcode@sha256:d7641b1d985fd53fbac071c663bf249007b9b387e16b7d576144588acb1d93f9`, Cirrus's Xcode 27.2 on macOS 27, whose 140 GB ASIF disk takes a `diskGiB` of 130 or more: 130 GiB is the disk it already holds, which the host leaves as it is, as the 140 GB that GiB rounds up to falls below the bytes the ASIF disk holds, which Tart refuses as a shrink.
- `runtime` names the host's one runtime, with its settings: `{ "smolvm": {prefix, archives?} }`, smolvm's install, `{ "tart": {binary, archives?} }`, the `tart` executable of a versioned install, [`boxd`](#boxd), or `{ "boat": {apiKeyFile, api?, environment?} }`, a boat account (see below).
- A smolvm host admits machines up to its RAM budget: physical RAM less smolvm's own reserve for the host, 6% of it, but at least 8 GiB and at most a quarter. That is at most 94% of it, below `smolvm.slice`'s cap of 97% (see Install), which leaves room for each VM's own memory beside its guest's.
- `machinePorts: {first, last}`, optional, is the range machines' SSH ports come from, 10000–19999 by default; `listen.port` lies outside it. A host refuses to start with machine ports in its box's ephemeral ports: on Linux the box's own `net.ipv4.ip_local_port_range`, read as the host starts, or the default 32768–60999 where it can't be read, and 49152–65535 on macOS. A Linux box set to hand out every port from 1024 up, as `1024 65535`, leaves machines only the privileged ports below 1024: narrow its range first, as with `sysctl -w net.ipv4.ip_local_port_range="32768 60999"`, and keep it across a boot with the line `net.ipv4.ip_local_port_range = 32768 60999` in a file under `/etc/sysctl.d/`. A smolvm machine's VM publishes its own port at each boot, so its host can't hold the port while the machine is stopped: a `start` whose port another program has taken since answers `Capacity`, naming the port, and records nothing on the VM: free the port and ask again. A program that takes it in the moment between the host's check and the boot fails the boot `Internal` with smolvm's own words instead.

A boat host drives one boat account:

- `apiKeyFile` names the file holding the account's API key, and `api`, optional, is boat's API, `https://boat.dev/api/v1` by default, and is `https`, or `http` only to a loopback address, as the key rides on every request. `environment`, optional, names the boat environment each create is made in, the account's default unless set. Set it when the key is limited to environments that don't include the default, which boat refuses at each create, `api_key_sandbox_forbidden`. The host still makes every sandbox with no account secrets, whatever the environment passes. The host waits at most 30 seconds for boat's answer to a read and a minute to a change, and takes a request unanswered by then as one whose answer was lost. A 429 whose code doesn't say the account has no room, one with no code included, is waited as its `Retry-After` asks, in seconds or until an HTTP date, at least a second and at most 30, and the request sent again, six sends in all.
- The host labels each sandbox it makes with its `id`, and lists only those, so give each host of an account its own ID. It sends each create under the Idempotency-Key `cbx-<host id>-<instance>`, so no two hosts and no two creates share one. When a create's answer is lost, the host looks for the sandbox by its labels before it sends the create again, under the same key, three sends in all; boat counts a start for a create it refuses because one under its key is still in progress, so on that refusal the host waits for the sandbox to be listed instead of sending the create again. At each check it deletes only the sandboxes the control plane retired there. Its room is the account's limit on active sandboxes and the starts boat counts per minute, hour and day, which `capacity` reads for the whole account, so two hosts of one account each count the other's machines too.
- Set `"bases": { "ubuntu": "my-base@<snapshotId>" }` using the name and `snapshotId` of a ready saved snapshot from `GET /saved-snapshots/{name}`. The provider's default Ubuntu image has no pinned revision. Use a dedicated account. Never replace a saved base in place or reuse a provider name: another writer could replace an image without changing its name.
- The host maps a request to an exact machine type available on the plan. For example, 2 CPUs, 4096 MiB and 80 GiB correspond to boat's `small`. Restart the host to refresh the types reported by `GET /limits`.
- A stopped machine changes type on boat's next start of it, which the resize spends and stops again; one boat starts at its old type is stopped again, and the resize fails `Internal`. boat counts every start, and a start within minutes of a stop gives back the same machine and counts none. A start whose answer was lost reads the sandbox until it rests and sends its resume again only while boat holds it stopped, three sends in all; a resume of a sandbox that already runs counts no start.
- A make, and a start that boat gives a new machine, wait for boat to copy every file of its snapshot onto the disk (`hydrated`) before the host prepares the guest. boat runs a sandbox before then, and programs started meanwhile have been seen to lose the sockets they made. A clone of a large build, or a start of a machine with a large home, waits for all of it, inside the step's 10 minutes (see below): a make that runs past them fails and its machine is deleted, and a start that does fails with the sandbox left running at boat until the next `start`, which finds it restored, or a `delete`, which waits for the restore to end.
- A build saves the stopped builder's disk as a boat snapshot, `cbx-<instance>`. Check [what boat saves](https://docs.boat.dev/snapshots/whats-saved) before choosing where setup writes files. The host waits up to two hours for `ready` before using the snapshot. A save can continue at boat after that timeout and cost money until deleted. boat keeps snapshots after their sandbox is gone and won't delete one still saving. Reserve the `cbx-` prefix for the host. If a save goes unanswered, the host keeps its reservation even when boat reports no such snapshot: the save may still arrive. Keep the host's state directory. Cleanup targets only that reservation.
- Every sandbox is made with no account secrets, no command history, no idle stop and no expiry, though boat may still stop a sandbox that fails, which then reads stopped. Setups and commands reach the guest over SSH from the host, never through boat's API. The host keeps its own SSH key in `stateDir`, in a folder and a file its user alone can read, and refuses to start, saying how to mend it, when it finds either open to its group or others, as OpenSSH refuses such a key at every command.
- A boat guest's sshd also answers on boat's public address, with key-only login. clankerbox never hands that address to a client, which reaches the machine through its host, and can't close it, since boat resets a guest's firewall rules on every start.

boat bills each provider call a step makes there, a make, start, stop, delete, resize or publication, so each provider call runs whole, its requests and its polls together. A host stop (see Deploy) cuts the step short as on any runtime, but only once the provider call in flight has ended. The time limit is 10 minutes except for the two-hour save.

```sh
clankerbox-host --config /etc/clankerbox/smolvm-1.json
```

The host exits 130 on SIGINT or SIGTERM and 1 when it fails.

### Boxd

Use one host, one private organization, one member and one region. **Only this host may start or change the snapshot sources.** [A Boxd fork](https://docs.boxd.sh/guides/fork.md) copies running processes unless its source is stopped. The host checks before it forks, but Boxd cannot make the fork conditional on that check. Never start, edit or replace a base or published builder from the console or another writer. Keep standby, hibernation, expiry and automations off.

Before creating the base:

- Use a clean organization and member without ambient variables, credentials or integrations. [Isolation doesn't exclude injected environment variables](https://docs.boxd.sh/guides/env-secrets.md). Use a member key, not an organization key that shares machines. Keep the key file readable by the host user alone.
- Require [proxy sign-in](https://docs.boxd.sh/guides/proxy-sign-in.md) by default in the organization. Disable provider SSH. Use isolated, private machines without exposed ports or peer networks.
- Use a dedicated Debian or Ubuntu VM made from a [machine spec](https://docs.boxd.sh/guides/machine-specs.md).
- Bind the host's SSH relay to loopback or an interface on a restricted private network. This applies to the listener's address too if you omit `publish.address`. Anyone using SSH remotely must already have private connectivity. Do not forward those ports publicly.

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
  "publish": { "address": "100.64.0.10" },
  "runtime": {
    "boxd": {
      "apiKeyFile": "boxd-key",
      "organization": "org-example",
      "region": "fra"
    }
  }
}
```

Set `organization` to the key’s exact organization ID, not its display name. Use `fra` or `nyc`. The key path is relative to the config. Choose 1, 2, 4 or 8 CPUs with 4096 MiB per CPU and exactly 100 GiB of disk. A larger machine first boots at the source size, stops, grows and boots again. Services in the image may therefore start twice, once undersized. ClankerBox runs setup only at the requested size. The disk cannot grow.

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
  "authorizedKeys": "authorized_keys.pub",
  "hosts": [
    {
      "id": "smolvm-1",
      "url": "https://100.64.0.10:8484",
      "token": "smolvm.token"
    },
    { "id": "tart-1", "url": "https://100.64.0.20:8484", "token": "tart.token" }
  ]
}
```

- For `listen` and each host connection see [Management access](#management-access). For HTTPS, `token` is the path to that host's credential relative to this config.
- `hosts` is in placement order. A base build needs a host offering that base and platform. A local snapshot needs its original host. A shared snapshot can supply a machine or child build on any compatible host with access to the same store.
- `draining: true` excludes the host from new base builds. It still runs existing machines and accepts clones and child builds from its snapshots.
- `stateDir`, relative to the config, holds `server.db` and the private `server.db.key` used to compare build inputs without storing scripts. Back them up and restore them together. The server refuses an incompatible database rather than migrating or resetting it. Use a fresh directory for a new installation and reuse it on restart. One process holds it at a time.
- `authorizedKeys`, relative to the config, is a public-key file, such as an `id_ed25519.pub`, or several concatenated: each line that isn't blank is `<type> <base64> [comment]`, so a private key or any other file is refused. The control plane reads the file on startup. Each new machine gets missing keys; removing a key from this file does not revoke it from existing disks or snapshots. To rotate keys, update the file, restart the server and remove obsolete keys in the guests and images too.
- `hookTimeout`, a whole number of seconds above 0, is how long a machine's guest hook may run before its stop or delete (see Writing a setup), 120 unless set.
- To add a host, add its line and restart the control plane. Machines keep running through the restart, and clients need nothing.

```sh
clankerbox-server --config /etc/clankerbox/server.json
```

The control plane exits 130 on SIGINT or SIGTERM and 1 when it fails. It stops at once: a write it began commits whole, it cuts open sessions and held reads as a crash would, and one that comes while it stops reaches no host and answers 503 at once, until the requests the stop cut have ended, milliseconds later, and then meets its connection closed, unanswered. It then closes every connection it still holds, one whose request never finishes arriving included, so no client holds its stop, and a mutation it cut or turned away answers `Unavailable` saying it may have run, and a read `Unavailable`, which a wait reads on through until it is back. A client reads a reverse proxy's 502, 503 or 504 in front of the control plane the same way. Its log holds what an operator acts on: a host that stops answering, with what its HTTP client said, its URL included, and answers again, a step a host refuses, a request that answers `Internal` or fails as no action declares, and a loop, recheck or build that fails. A client never reads a host's URL: a request that meets a host with no usable answer is `Unavailable`, saying `host <id> didn't answer` and why, such as a status the host contract doesn't declare, or `host <id> is stopping` for the 503 a host's server answers while it stops. Each line of a machine's or build copy's own work names it, and the step it follows. An answered request, a refusal or a path no route takes included, logs at debug, which `--log-level debug` shows, and a request its client abandons or the stop cuts logs nothing.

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

To customize either build, add `setup: ./setup.sh` or point `setup` at a directory containing `setup.sh`. Paths are relative to the YAML file. Set `setupTimeout: 15m` to override the host's default. The client reads the script and sends it with each build. The control plane doesn't keep a recipe.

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

Concurrent builds of one name share an operation when they resolve to the same source and request the same resources, setup and effective timeout (10 minutes by default). Different inputs conflict. After publication or failure a fresh request starts a new build. If a build fails with `Capacity`, free up room and use a new request ID. The original ID still identifies the failed build.

**If you lose the reply**, use `clankerbox operation lookup REQUEST_ID --json`. Before sending, `snapshot build`, `create`, `start`, `stop`, `resize` and `delete` print a fresh request ID to stderr unless you supply one with `--request-id`. Use a unique, non-secret ID. Each request gets its own receipt even when builds share an operation. The receipt identifies the original operation for seven days after it finishes. A missing receipt is not proof that nothing ran. Don't resubmit to find out.

For a build, `operation get` and `operation lookup` show the latest known step, the failed step and reason on failure, and outstanding cleanup separately. A timeout or disconnect ends only your wait. If the host loses the report of a setup that may have run, check its effects before starting another build.

For a shared snapshot, `clankerbox operation get "$op" --json` and the SDK's `getOperation` can show `transfer` with the phase, bytes done and total. Short transfers may finish between reports. If you see `TransferFailed`, check storage access, compatibility, free space and integrity before trying again. A transfer error never selects a different snapshot or reruns setup.

A create copies the snapshot current when accepted, even if a replacement finishes before the machine boots. Ask for at least the memory and disk shown by `snapshot get` for that snapshot. A first build has no usable snapshot until it publishes. A failed replacement leaves the name unchanged. Deleting the name prevents an outstanding build from publishing and frees the name for reuse. A copy already in progress can finish.

Publication is success. Cleanup can take longer and a builder can still cost money while `cleanupPending` is true. On smolvm the pack includes the stopped builder's root filesystem and `/workspace`, not its volumes or layer cache. The packing helper can use up to 4 GiB outside the host's RAM budget. The VM that seeds an image counts toward the budget but not the `capacity` report.

### Work on a machine

The machine above keeps its own disk. Log in as `admin` with a key in the server's `authorizedKeys` file, or run commands through the host with `exec`.

```sh
clankerbox machines --label app=web
clankerbox get "$id"
clankerbox ssh "$id" -- uptime
ssh "$id.cbx"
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

- Supply all three resources explicitly. A resize can grow CPU, memory or disk but cannot shrink any of them.
- A lifecycle command waits for its own operation, including across a short restart of the control plane. With `--no-wait` it prints the operation ID instead. Use `clankerbox operation follow "$op" --json` for the result, including `machine.id`. Use `get` for the machine's current state, which may have changed since the operation finished.
- Only one lifecycle change can run on a machine. A competing change gets `Busy`. Follow the active operation when one is named, then decide whether the change is still needed. The control plane checks every machine every 30 s: one its runtime stopped while asked to run rests `failed` until a `start` boots it cold (see SDK), and one that runs while asked to stay stopped is stopped again.
- A `resize` of a boat machine changes its type, which spends a start (see Run a host). A running machine's stop for a resize closes its sessions and runs its stop hook, its start counts in `boots`, and one that finds no room rests `failed` with `Capacity`. smolvm grows the guest's filesystem at the next boot, boat gives the disk of the type, and on a Mac the base's Tart guest agent grows APFS at the next boot. Only a confirmed stop for the resize lets it restart the machine. If the host restarts and loses the result, the control plane reads back the allocation. Matching sizes can confirm a stopped machine's resize, but can't prove why a running machine stopped. In that case the resize fails without a restart. A start checks the actual allocation before admitting the machine. If the allocation is unreadable after a failed or interrupted resize, `get` shows the last known sizes. Admission and `capacity` count the higher RAM request for a running machine until the control plane confirms the allocation.
- A machine's delete that fails runs again at the next check.
- A request on a machine whose host can't be reached stays saved, and its wait reads on, failing `Unavailable` once the host has been unreachable for two minutes; it acts once the host answers.
- `file upload` and `file download` copy one regular file. Give an absolute guest path and an existing parent directory. Use `--user` to select a guest account instead of root. Reads follow symlinks. A destination cannot be a symlink.
  - **Replacing a file changes its permissions.** A copy goes to a private file in the destination directory, then replaces the name in one rename. You need room for both files and permission to rename there. The new file belongs to the writing account, without the old execute bit. Other hard links still refer to the old contents.
  - A cut upload can leave the old file or the complete new one. Check before retrying. A crash can leave a private temporary file.
  - Use `-` as the local download path for raw stdout. Check the exit status before using the result: a pipe can receive a prefix on failure. Upload from a file, not stdin, since a pipe can end without telling the CLI the producer failed.
- `exec` runs a program directly, as root unless you name a guest account with `--user`. Use `--cwd` to choose a directory and `-- sh -c '…'` for shell syntax. Pass secrets on stdin with `--stdin` or use `--env NAME` to read a local variable. A value in `--env NAME=VALUE` is visible on your command line.
  - Without `--stdin`, the command sees EOF. stdout and stderr carry the original bytes separately. The CLI exits with the command's code, 128 plus its signal, or 124 on timeout. To distinguish a timeout from a program that exits 124, use `--json`. Expect one line per `Stdout` or `Stderr` event with base64 `data`, then a final status or error. If stdout stays blocked through the timeout and the 30 s cleanup and reply allowance, the CLI exits 1 without waiting for that last line.
  - A timeout, cancellation or lost session tells the guest to end unfinished work. A silent connection loss can take over a minute to detect and clean up. A disconnect isn't confirmation. On `TimedOut` with `confirmed: false`, the guest couldn't confirm cleanup either.
  - The guest tracks the direct child, its descendants and processes carrying a random `CLANKERBOX_EXEC` mark. It sends TERM and gives them five seconds before forcing an end. A descendant that strips the mark and loses its parent can escape discovery. A command that exits normally can leave a service running if the service closes the command's pipes.
  - Cleanup needs `/bin/sh`, `awk` and `date`, plus `grep` and `xargs` on Linux or `ps` on macOS.
- `--label` tags a machine on `create`. A machine takes at most 16 labels; a key is a name like a resource's, and a value up to 63 characters. A key that isn't a name is refused `Invalid`, naming it, before anything is sent.
- `ssh` pins the machine's host key and logs in as `admin`. `get` shows the login under `SSH` while the machine runs, and while its host can't be read (`STATE` `unknown`), if it was last read running and is asked to run still, as its VM may run then; a machine with no host key on record has none, and `ssh` answers `WrongState` saying so. The control plane can't tell whether a client reaches a host it can't, so it shows the login; where the runtime's endpoint is the host's relay, as on Tart and boat, a host that doesn't answer leaves that login dead too, as the relay runs in the host. So `ssh` and `ssh-proxy` give up on an endpoint that hasn't connected and sent its banner within 15 s of the dial, which follows a read of the machine, itself up to 10 s on a host that doesn't answer: `ssh` with ssh's own `Connection timed out during banner exchange`, naming the address, and `ssh-proxy`, and so an ssh through the SSH config clankerbox keeps, with `Unavailable`, naming the machine and the address. That config sets no `ConnectTimeout`, as one would end ssh while the proxy still reads the machine, naming none. Once the endpoint has sent its banner, both `ssh` and that config have ssh ask a quiet endpoint whether it is there every 30 s and end the session, saying `Timeout, server not responding`, after 4 asks go unanswered, so a relay that holds a dead host's connection open ends the session within two and a half minutes, and a network that drops for less than two minutes doesn't end one. `ssh` sets them ahead of your arguments, so a later `-o ServerAliveInterval` doesn't change them; in the config, a `ServerAliveInterval` or `ServerAliveCountMax` of your own for the machine comes first and wins.
- Plain OpenSSH reaches machines as `<id>.cbx`, so `ssh "$id.cbx"`, scp, rsync and tools that run ssh work. On the default client config, commands keep `~/.ssh/clankerbox` with one `Host *.cbx` block, as `admin`, and end `~/.ssh/config` with `Match all` and `Include clankerbox`, so your own entries come first and win. `exec` suppresses SSH config warnings to keep the command’s stderr intact. Each connection runs `clankerbox ssh-proxy` and `clankerbox ssh-known-hosts` for the machine's current endpoint and host key, so nothing goes stale when a port changes, and the connection goes straight to the machine's host. Both run through your login shell, `$SHELL` as of the command that wrote the file (`/bin/sh` without one), so `clankerbox` must be on the `PATH` that shell sets up, even for an app started outside a terminal. `CLANKERBOX_SSH_CONFIG=false` removes both.

### Reach a service on the machine

If the app listens on the guest’s `127.0.0.1:8080`, run:

```sh
clankerbox forward "$id" 8080 --local 3000
```

Open `http://127.0.0.1:3000` on your computer. Omit `--local` to choose a free port automatically. The printed address (`host` and `port` with `--json`) means the local listener is ready. Each connection dials the guest separately. A refused connection doesn't stop the listener. Ctrl-C or loss of the machine session closes it and its connections.

**Anyone who can reach that local port can use the service.** This can include other users on your computer and web pages. Forward only on a trusted device and keep the app's own access controls. The browser needs no fleet credentials. The forward carries TCP bytes unchanged, including HTTP headers and WebSocket upgrades.

### Shared terminals

Use `terminal run` instead of `exec` when a program should keep running after you disconnect. It runs in a PTY, so stdout and stderr share one stream and the terminal can echo input. A relative `--cwd` starts from the account’s home directory. Keep the machine ID, account (root by default) and terminal ID. A terminal doesn't keep the machine awake or preserve a process across a reboot.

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

### Writing a setup

Setup runs once as `admin` in its home on a private builder. Linux holds the script in memory in `/dev/shm`. On macOS the interpreter reads a pipe at `/dev/fd/3`, so it must accept a non-seekable script. Neither platform saves the script in the snapshot. Anything the script writes to disk can reach every clone.

Keep `/var/lib/clankerbox` for the host. Only a new disk gets a new identity and the matching guest and Clankermux executables. Each connection uses the runtime’s private VM agent or Boat’s pinned SSH session. The host checks the disk’s machine ID, instance and guest version on that connection before sending work. This catches misdirected commands, not a malicious guest administrator. The guest program opens no port.

Before setup, clankerbox prepares the guest as root:

- on smolvm, Boxd and boat, it installs `openssh-server`, `sudo`, `perl` and `libnss-myhostname` with `apt-get`, creates `admin` where the image lacks it, and sets `PermitRootLogin no`. An image without `apt-get` is refused: build on a Debian or Ubuntu image;
- on Tart, whose bases ship `admin`, it sets the clock and resolvers after verification on each boot (see Run a host);
- it gives `admin` passwordless `sudo`, and installs each key of the server config's `authorizedKeys` that its `~/.ssh/authorized_keys` lacks, so the snapshot holds them.

A setup that needs root uses `sudo`. It may:

- write `/etc/clankerbox/start`, run as root after each boot: idempotent, daemonizing what it launches, and exiting 0 once it's up. clankerbox relaunches sshd itself, before the hook runs;
- write `/etc/clankerbox/new-identity`, run when a clone gets its new identity, to reset per-machine state of its own;
- write `/etc/clankerbox/stop` and `/etc/clankerbox/delete`, each run as root before its step and only while the machine runs, to finish the guest's work, such as flushing what it ships. Each runs under the control plane's `hookTimeout`, 120 seconds unless the server config sets it, so a hook bounds its own work below that. A stop keeps no memory, so nothing a hook leaves in memory survives it. A hook runs only in a guest that has taken its own identity, so a clone whose make ends before then runs none, while one whose `start` hook fails, later in the make, runs its `delete` as it is undone. A stop or delete of a machine that isn't running runs none, so work needed before every delete belongs in `stop` too. A hook may run more than once, and a host stop may cut it short, so it must be idempotent. If a hook times out or the host cuts it short, the host asks the guest to end it and its descendants over a separate verified connection. One that fails or runs past its time is logged on the host, and the step goes on. Builders skip working-machine hooks, so a parent snapshot's startup and shutdown scripts don't change the disk of a child snapshot.

Keep credentials out of the disk: every machine and child snapshot gets a copy.

## Deploy

Install each package in a versioned prefix; VMs never reference it, so a release replaces it while machines run. Its bin runs the `node` on the service's `PATH`, which must be one its `engines.node` allows.

```sh
npm install --global --prefix /opt/clankerbox/<version> @gjermundgaraba/clankerbox-host@<version>
```

**smolvm**, as root, in a system unit:

```ini
[Unit]
Description=clankerbox host (smolvm)
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
ExecStart=/opt/clankerbox/<version>/bin/clankerbox-host --config /etc/clankerbox/smolvm-1.json
KillMode=mixed
TimeoutStopSec=300
SuccessExitStatus=130
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

VMs run in their own scopes, so restarting the unit leaves them running. `KillMode=mixed` sends a stop's SIGTERM to the host alone. The host cuts each step in flight, but lets a smolvm stop it has begun finish, as a SIGTERM to that smolvm call would leave it half done. The host closes each session and waits up to 15 s for the guest to confirm cleanup. It logs a warning if it cannot confirm, then goes on. Ending the runtime connection can take extra time. For a setup, ending the script and removing its temporary file can take up to 50 s. A request that reaches the host while it stops answers 503 at once, and its connection closes, so it holds the stop no time. Once what was in flight has ended, the host closes every connection it still holds, one whose request never finishes arriving included, and exits. `TimeoutStopSec=300` bounds that wait, with room for smolvm's longest stop; systemd then kills what is left.

**boat** runs in the same kind of unit, `KillMode=mixed` included, as any user that owns its `stateDir` and reads its key file, with `TimeoutStopSec=660`. A stop closes sessions as on smolvm, but waits for each provider call in flight, a sweep's deletes included, which runs whole for up to 10 minutes (see Run a host), so `TimeoutStopSec` must be above that. A host systemd kills mid-step leaves the step's calls to the provider part done, and once the host is back the control plane decides that step afresh, as after any host restart.

A boat host reads its account's limits before it serves anything. While its provider doesn't answer, it serves nothing and logs nothing: it sends the read six times, each bounded at 30 seconds, and exits 1 after about 3 minutes, saying it couldn't read the account's limits; one the provider refuses outright exits at once. `Restart=on-failure` starts it again 5 s later, until the provider answers. Its machines run on at the provider meanwhile, and read `unknown` on the control plane, as a host that is down leaves them.

A host's log holds one info line for each step it ends, done, cancelled or failed with its error's first line, annotated with its `operation`, its `step` and its machine or snapshot; an error for a step that died, with its cause; a warning for what a host went on past, such as a leftover it couldn't remove; and no line for a request it answered: the control plane reads and polls each host every few seconds. A request that answers `Internal`, or fails as no declared error does, logs an error with its cause; any other answer, `Unavailable` and a 404 for a path that names no action included, logs at debug; one cut short, by its caller or by the host's stop, logs nothing. `--log-level debug` on `ExecStart` logs every response too, with its method, path and status.

**The control plane** runs in the same kind of unit, as any user that owns its `stateDir`, with `ExecStart=/opt/clankerbox/<version>/bin/clankerbox-server --config /etc/clankerbox/server.json`. It runs no VMs and can share a box with a host, or run on a separate machine. Keep a backup of its `stateDir`: with the file gone, the VMs run on with nothing that knows them.

**Leftovers at a provider.** A boat host keeps a tombstone of each machine it deleted in `tombstones.json` under its `stateDir`, for a day from that delete and after it for as long as each sweep still finds the machine at the provider, and deletes whatever of that machine lands at the provider meanwhile, so three things leave resources at the provider, billed, that no sweep reaches: a wiped `stateDir`, a second control plane over the same hosts, and a restored backup older than what was made since. A tombstoned machine whose delete fails stays billed until a sweep deletes it: its host's log warns once, `sweep: couldn't delete machine <instance> (<handle>)`, each sweep after tries again, and the one that deletes it logs `sweep: deleted` at info. Find them by the host's mark. The host labels each sandbox `cbx-host=<host id>` and `cbx-instance=<instance>`, and names each snapshot `cbx-<instance>`. One whose instance no row holds is a leftover. The rows' instances are in the store, which the control plane holds locked while it runs, so stop it first:

```sh
sqlite3 -readonly <stateDir>/server.db 'SELECT instance FROM machines UNION SELECT instance FROM copies'
```

Start the control plane again, and delete each leftover in the provider's console or API. Don't delete a marked resource the query lists.

**tart**, as the operator's user, in a LaunchAgent in its GUI session, with `KeepAlive` set to `{SuccessfulExit: false}` and `ExitTimeOut` to `60`; stop it with `launchctl bootout gui/<uid>/<label>`. A stop's SIGTERM ends the host once each `tart stop` it has begun has finished, a guest's shutdown taking about 6 s on a Mac, which the host bounds at 70 s. `ExitTimeOut` gives it that time, up to 60 s, the most launchd gives a LaunchAgent on macOS 27.2, which shows a larger value as 60: past it, or past launchd's default of 5 s, launchd kills the host mid-step, so the step's report is lost and the control plane decides it afresh once the host is back. A stop closes sessions as on smolvm, alongside the `tart` commands it waits for. launchd's SIGTERM reaches the host alone, and once it exits, what is left of its process group, its `tart exec`s among them, measured on macOS 27.2 with a job of that shape. Each boot of a machine, as the host makes or starts it, ends with the host setting the guest's clock to its own with `sudo date`, and naming the public resolvers `1.1.1.1` and `9.9.9.9` on each of the guest's network services that names none, as Softnet blocks the gateway's resolver the guest gets by DHCP; a start of a machine that runs does both again, so a start retried after that step failed does them. A machine from the base boots about two weeks behind. A service whose resolvers a setup or a user set keeps them; machines from a snapshot keep the guest's. The clock keeps macOS's own time server, `time.apple.com`. Pull each base with `tart pull` as that user before its first build. Apple allows two running macOS VMs on a Mac, whoever runs them, so a Tart host counts toward them each of its machines that runs and every other `tart run` process `ps` shows on the Mac, in any Tart home: one of the host's own `tart`, whatever its file is named, or of an executable named `tart`, run through a link of any name too. `capacity` and each boot count the operator's own VMs too, and a Linux VM a Tart runs as well. `ps` shows the arguments of every user's processes, root's and the system's among them on macOS 27.2. A run it can't tell from `ps` isn't counted: one of another Tart home through a copy of Tart's executable under another name, or through some paths that hold a space, as `ps` joins a process's arguments with spaces. Nor is a macOS VM another program runs. A limit caught before cloning returns `Capacity`. If the Mac refuses a boot after cloning a shared snapshot, the create fails `Internal` instead of starting again elsewhere. Free a slot and retry with a fresh request ID. Other boots refused at the limit return `Capacity`. The host reads each machine as Tart does, from its VM's directory in the Tart home and the lock a `tart run` holds on the VM's `config.json`, which it reads with macOS's `/usr/bin/perl`, so a host refuses to start, naming it, where that Perl doesn't run, and from the VM's launchd job, never with `tart list`, so a read takes as long however many VMs and snapshots the home holds. A machine runs while its job starts or runs it or any process holds that lock, so one you stop and then `tart run` yourself, under any name, say to see its screen, reads running: the control plane's next check, which finds a machine asked to be stopped running, shuts it down, as a stop does.

**Network:** For [management access](#management-access) over HTTPS, allow the following connections. A local socket needs no network port.

| From | To | Port | For |
| --- | --- | --- | --- |
| Clients | The control plane | its `listen.port` | every command |
| The control plane | Each host | its `listen.port` | steps and reads |
| Clients that run `ssh` | Each host | its `machinePorts` | SSH straight to machines |

Clients never need a host's API port. The control plane and each host refuse any request that carries an `Origin` header, as every request a browser sends does, `Invalid` naming it: a web page whose name was rebound to their address, in a browser on any machine that reaches them, could otherwise act on every machine. A proxy in front of either must not add `Origin`. The control plane logs one line when a host stops answering, and one when it answers again. On a smolvm or Tart host, guests can reach the box's public addresses: a host API listening on one is in reach of its own guests, which its token then keeps out, and anything else listening there has only its own guard. Keep the host's API on a private address where the control plane can reach it, and for smolvm and Tart only, publish machines' SSH on the public one with `publish.address`. On macOS with the application firewall on, allow incoming connections for each new `node` binary, which allows them for every program that `node` runs.

**Machine sessions.** Proxies on either hop must pass HTTP/1.1 `Upgrade: clankerbox-session` on `POST /session` and leave the connection open for bidirectional traffic. No extra port is needed. A session gives operator access, not read-only terminal access.

## SDK

`@gjermundgaraba/clankerbox-sdk` holds the API's schemas, errors and the client. Use `{ url, token }` for HTTPS, where `token` is a `Redacted` client credential. The Node transport also accepts `{ socket }` with an absolute path. SDK 1.2.3 talks to a control plane of release 1.2.x, which refuses other releases. It runs in Node, through `./node`, not in a browser page: the browser blocks its calls to another origin, as the control plane serves no CORS, and the control plane refuses the rest, which carry `Origin`. The SDK takes Effect and `@effect/platform-node` `~4.2.0` and `@gjermundgaraba/effect-actions` `>=0.40.0 <0.41.0` as peer dependencies: upgrade them together.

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
    setup: { script: yield* readSetup("recipes/dev"), timeoutSeconds: 900 },
  });

  const { machine } = yield* client.createMachine({
    snapshot: "dev",
    ...resources,
  });

  const session = yield* NodeClient.session(connection, machine.id);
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
}).pipe(
  Effect.scoped,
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

- Every action is a method named and typed as in the contract (`api.ts`), such as `client.stopMachine({ id })` or `client.listHosts()`, its input optional where each of its fields is, and fails with tagged errors (`errors.ts`); `retryable(error)` says whether to try again.
- Over the wire, a control plane with no usable answer from a host answers 503 in one of two ways. effect-actions' built-in `Unavailable`, a `message` and `Retry-After: 1`, means nothing was recorded or sent, so trying again is safe. `Unconfirmed`, a `message` and no `Retry-After`, applies only to opening a session: the host may have received the handshake. No command travels in that request. The client reads both as `Unavailable`, `readOnly` true for the first and false for the second, so an SDK caller sees one error; a raw HTTP caller sees the two tags.
- The client returns a machine operation for each lifecycle change (or `"absent"` when deleting a missing machine). It waits by default, returning the machine at completion under `machine` or failing with the operation’s error. `Client.make({ url, token }, { noWait: true })` skips the wait. A lost reply does not prove a mutation failed. Check the result before requesting more work.
- `machine.boots` counts the cold boots a machine ran in that the control plane knows of, so a program that kept the count it last read knows its memory and processes are gone when the count has risen. No runtime reports a reboot in place, or a stop and start it makes by itself between two reads, so an unchanged count doesn't prove the machine's memory and processes survived. `machine.unasked` is the last change no request asked for, with when a read found it: a machine its runtime `stopped` while it was asked to run, one that `started` while asked to stay stopped, which the control plane stops again, or one `lost`. A stop is asked for, so it is never one. A machine its runtime stopped is never started again by the control plane: it rests `failed`, its `error` a `WrongState` saying nothing will start it, until a request starts it. Such a machine is intact, its disk kept, and not broken: answer `failed` with an `unasked` stop with `start`, never a delete and a create again, which loses its disk.
- Save `newRequestId()` before sending if you need recovery after a crash. Use `client.lookupRequest({ requestId })` to recover the operation, then `client.followOperation({ id })` to wait. If omitted, the SDK generates an ID and includes it in build and machine change errors. While a receipt exists, the same request ID with changed input is a `Conflict`, even if the new input would join the same operation.
- Track a machine change or build with `client.getOperation({ id })`. Inspect the current name with `client.getSnapshot({ id: "web" })`. The operation tells you whether your build published, even if a different build has since replaced it.
- `readFile` and `writeFile` take whole files in memory. For larger files, pass a byte stream to `NodeClient.upload(session, { path, user, source })` or consume the stream from `NodeClient.download(session, { path, user })`. A failed source never replaces the destination. Consume a download to the end to confirm success. Stopping early cancels that transfer, not the session.
- `NodeClient.exec(session, options)` accepts an optional byte stream as `stdin`. It waits for each output callback to finish before consuming more. Keep the callbacks interruptible. `timeoutSeconds` includes output draining. The SDK allows another 30 s for cleanup and the reply, then interrupts the operation even if an output callback is stalled.
- The result is `Exited` with `code`, `Signaled` with `signal`, `TimedOut` with `confirmed`, or `NotStarted` with `reason`. If you get `OperationInterrupted` instead, the outcome is unknown. Do not retry blindly.
- `client.listMachines()` lists every machine and takes `{ labels }` to filter by labels.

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

Relay only `viewer.frames` and `viewer.write(frame)`, one binary [Clankermux v2 frame](https://github.com/gjermundgaraba/clankermux/blob/v0.11.0/PROTOCOL.md#attach) at a time in each direction, starting with the viewer's HELLO. Use a matching renderer (`ghostty-vt@1.1.0`); the SDK doesn't render. Close the viewer's Effect scope to detach. To reconnect, attach again with the same terminal reference. Only resume from an incarnation, offset and marker if the renderer still has that screen. A fresh snapshot can show a live terminal.

`inspectTerminal` distinguishes a restored screen (no process) from running and exited. A running screen can lack a PID while output drains. Use `sendTerminal` for bytes, `stopTerminal` to request termination and `followTerminal(session, terminal, { after: 0 })` for the [tail and exit](#shared-terminals). The SDK returns bytes directly. These are trusted caller operations, not viewer permissions.

## Build and release

Run `vp install` to install the workspace dependencies. Install `rustup` before building the host or running the app tests: both build the guest, using the toolchain in `rust-toolchain.toml`. Run `vp run guest` to build just the guest binaries. The first build uses `curl` to fetch the pinned Clankermux releases and verifies their SHA-256 digests. The host bundles them so guests need no download; the Linux terminal binary requires glibc. Packaging all three requires an Apple Silicon Mac. The guest takes its version from the host package at compile time.

A pushed tag publishes. Bump the version of every published package, commit, tag `v<version>`, and push the tag. `.github/workflows/npm.yml` checks that the tag names that version, then publishes each package whose version npm doesn't have yet, through npm trusted publishing. A new package's first version is published by hand with `vp pm publish`, then trusted with `npm trust github <package> --repo <repo> --file npm.yml --allow-publish`, which confirms at a terminal and signs in through the browser.

## License

MIT, see [LICENSE](LICENSE).
