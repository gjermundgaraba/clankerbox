# clankerbox

clankerbox runs machines (VMs) for coding agents and reports where each one is reachable over SSH.

- Lifecycle: create, start, stop, resize, delete, fork, checkpoint capture and restore.
- Five runtimes a host can run: `smolvm`, Linux guests on a Linux host, with disk copies; `tart`, macOS guests on a Mac under Tart, with disk copies; `smol-cloud`, Linux guests at the smol cloud provider under one account, with disk copies; `boat`, Linux sandboxes of a [boat](https://boat.dev/) account, in its fixed machine types, with disk copies; and `agent-sandbox`, Linux containers in a Kubernetes namespace under the [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) controller, with disk copies. Each host and each machine names its runtime.
- A client talks to one control plane, `clankerbox-server`, by machine name. It never learns which host a machine is on. Adding a host is one line in the control plane's config.
- A template lives on the control plane: a base, sizes and builds, each a copy of a machine its setup ran on. A create from a template clones its current build, so no setup runs.
- Each machine exposes only SSH, reported as a `host:port` with the guest's host key. That key is Ed25519: each new machine, fork or restore replaces the image's host keys with one new Ed25519 key. A Linux guest serves only that key, and a macOS guest on Tart all three, since its sshd makes new RSA and ECDSA keys beside it at its first connection. A machine can also request the tailnet: it then joins it as its own node, with a key the control plane mints for each join, so its ports are reachable there.
- Management connections use HTTPS with an operator-issued token or a private local Unix socket. See [Management access](#management-access).

## When something fails

| What fails | What you see |
| --- | --- |
| The control plane is down | Running machines keep running. Open SSH sessions stay up. A new `ssh` fails, since it asks the control plane where the machine is. Every other command fails `Unavailable`. A step a host already has runs to its end. |
| The control plane comes back | It finds each step in flight on its host, and carries on. A template build that was running ends failed and its builder is deleted, since a setup is never stored. |
| A host is unreachable | Its machines read `unknown`, phase `waiting`. A request on one stays saved, and its wait reads on as through an outage of the control plane, ending `Unavailable` once the host has been unreachable for two minutes; it acts when the host is back. A create goes to another host, and only fails if no host could take it. |
| A host restarts | Its VMs stay up. A step it held ends, and the control plane decides afresh from the VM's state. An `exec` through it fails `Unavailable` once the host's stop has ended its command in the guest, as a cut exec's is ended, and a request that reaches the host while it stops fails `Unavailable` at once, with nothing sent to its runtime; no connection holds the stop, one whose request never finishes arriving included. A create it held is undone, and a capture it held fails and leaves no checkpoint. A smolvm host that starts, or whose create's boot is cut short or fails, removes the VM smolvm runs to seed an image for a machine's first boot when the smolvm call that ran it has ended. |
| A template build's host stops answering | The build rides out a fault shorter than a recheck, 30 s, and fails `Unavailable` past that, and the template's current build stays as it was. Its builder goes once the host is back. |
| A create fails | The VM is deleted, again at each recheck while that fails, and the row stays `failed` to say why, for a day once the VM is gone. `delete` clears it. A create of the name replaces it once the VM is gone, and answers `Conflict` until then. |
| A host has no room for a create | The create moves to the next host of its runtime, never to another runtime. |

Machines and checkpoints stay on the host they were made on: forks and restores land beside their source, and machines don't move between hosts yet.

The control plane is one instance over one SQLite file. Back up its state directory: it is the only record of what exists.

The npm packages are `@gjermundgaraba/clankerbox` (the CLI), `@gjermundgaraba/clankerbox-server`, `@gjermundgaraba/clankerbox-host`, and the TypeScript SDK `@gjermundgaraba/clankerbox-sdk`. All four share a version, and a control plane refuses a client or host of another `major.minor`, so upgrade them together. `clankerbox hosts` shows such a host `incompatible`, with why under `PROBLEM`, as it does one that answers in another contract, and the control plane uses it for nothing: a create passes it over, saying why.

## Install

Each package needs the Node release in `.node-version` or later. The CLI bundles everything it runs. The control plane and the host bundle the SDK, the host contract and the serving package, and install `effect`, `@effect/platform-node` and `@gjermundgaraba/effect-actions` from npm, the control plane `xstate` too, with what those depend on. The SDK takes `effect`, `@effect/platform-node` and `@gjermundgaraba/effect-actions` as peers, from the program that uses it.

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
| smol-cloud | Any host that reaches `api.smolmachines.com` | A smol cloud account's API key, in a file only the host's user reads |
| boat | Any host that reaches `boat.dev` and its sandboxes' SSH | A boat account's API key, in a file only the host's user reads, and OpenSSH's `ssh` and `ssh-keygen` |
| agent-sandbox | Any host that reaches a Kubernetes API server, in its cluster or outside it | agent-sandbox v1.0 or later in the cluster, checked on the release and Kubernetes node `apps/host/tests/kind/cluster.sh` pins, and a namespace whose service account may get, list, create, patch and delete `sandboxes` and `persistentvolumeclaims`, get, list, create and delete `pods`, get and create `pods/exec` and `pods/portforward`, get, list, create and delete `volumesnapshots`, and list `resourcequotas`; a storage class whose CSI driver takes volume snapshots, with the snapshot controller and a default `VolumeSnapshotClass` for that driver; and a network policy that isolates its pods (see below), as `apps/host/tests/kind/cluster.sh` grants it |

smolvm:

```sh
version=1.37.7
prefix=/opt/smolvm/$version
HOME=$prefix install.sh --version $version --prefix $prefix --no-modify-path
```

smolvm expands each disk template beside its `.zst` file on first use. A host refuses to start on a prefix that holds a template in neither form.

The prefix must carry no POSIX ACL, which it inherits from a parent with a default ACL, as some images set on `/opt`: smolvm's guest kernel can't copy an ACL'd directory of the agent rootfs up into its root, so every fork, and every capture of a stopped machine, would fail `Not supported`. A host refuses to start on such a prefix, naming a file that carries one; `setfacl -bR <prefix>` strips them.

A box runs one smolvm host. smolvm counts each VM's uid up from the same base in every host's state and names its systemd scope by the VM alone, so a smolvm host holds the abstract unix socket `@clankerbox-smolvm-host` while it runs, ends every connection to it at once, and lets it go on its stop without waiting on anyone. A second one, under any `stateDir`, refuses to start, and `sudo ss -xlp | grep clankerbox-smolvm-host` names the PID that holds it. The kernel frees the name however a host ends, so an old `stateDir` left beside the live one stops nothing. The lock holds between hosts in one network namespace, as an abstract socket belongs to one. Any local process can take the name first, and then keeps every smolvm host on the box from starting until it lets go: the host refuses as it would beside another host, and the same `ss` names that process.

smolvm runs every VM in `smolvm.slice`. Cap it at 97% of physical RAM, once per host, so that VMs that outgrow the RAM budget are killed rather than the host's own services. The host doesn't check for it; `systemctl show smolvm.slice -p MemoryMax` does.

```sh
printf '[Slice]\nMemoryMax=97%%\n' > /etc/systemd/system/smolvm.slice
systemctl daemon-reload
```

A smolvm host never pauses a VM, and smolvm pauses one only when asked or from its `serve` daemon's memory guard, which hosts don't run. A VM something else paused reads `stopped`, and a `start` of it runs `machine start`, which smolvm refuses for a paused VM, so the start fails `Internal` with smolvm's error and boots nothing. This path has not run on any host. Resume such a VM with smolvm itself, or stop it, before asking clankerbox to start it.

Softnet, for Tart: `sudo install -o root -g wheel -m 4755 softnet /usr/local/bin/softnet`.

### Upgrading smolvm

A smolvm host's runtime pin names the smolvm release in its `runtime.smolvm.prefix`, so moving it to another release:

- Install the new release into its own prefix, as above, point `runtime.smolvm.prefix` at it and restart the host. Keep the old prefix until its last machine is deleted, since running VMs and their disks still use it.
- A machine left running across the move can't be forked or captured while it runs, until it is stopped and started again under the new release: a `fork` or `checkpoint capture` of it running answers `PinMismatch` and records nothing. A stopped one copies, and `stop --capture` stops it before it captures.
- Checkpoints of a running machine captured before hold its RAM state, and can't be restored: a `restore` of one answers `PinMismatch` and records nothing. Delete them, and capture again where needed. Those of a stopped machine that a host of this release or later captured restore under any release.
- The first create of each base pulls its image again.

## Management access

Choose separately for clients calling the control plane and the control plane calling each host. The caller gets full access to that API. Keep credentials and sockets out of guests and browsers. A private address, including loopback, does not replace authentication.

**Local socket.** Run both ends as the same OS account. Create a private directory owned by that account (mode `0700`). For example, set `"listen": { "socket": "/run/clankerbox/server.sock" }` on the control plane and use `{ "socket": "/run/clankerbox/server.sock" }` as the CLI config. To use a local host, set its own `listen.socket`, give it an explicit `publish.address` for guest SSH and use `{ "id": "smolvm-1", "socket": "/run/clankerbox/host.sock" }` in the control plane's `hosts`. No token or certificate is needed.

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
- `bases` maps names clients ask for to images, pinned by digest. Hosts offering the same image should use the same name, as a create may land on any of them. The release was checked on smolvm's `ubuntu` above and on Tart's `macos`, `ghcr.io/cirruslabs/macos-golden-gate-xcode@sha256:d7641b1d985fd53fbac071c663bf249007b9b387e16b7d576144588acb1d93f9`, Cirrus's Xcode 27.2 on macOS 27, whose 140 GB ASIF disk takes a `diskGib` of 130 or more: 130 GiB is the disk it already holds, which the host leaves as it is, as the 140 GB that GiB rounds up to falls below the bytes the ASIF disk holds, which Tart refuses as a shrink. A create names one of these bases, and a host refuses any other as `NotOffered`. A template build clones its own copy, so a build made from a tag keeps the image the tag named then.
- `runtime` names the host's one runtime, with its settings: `{ "smolvm": {prefix} }`, smolvm's install, `{ "tart": {binary} }`, the `tart` executable of a versioned install, `{ "boat": {apiKeyFile, api?, environment?} }`, a boat account (see below), `{ "agent-sandbox": {namespace, api?, tokenFile?, caFile?, storageClass?, runtimeClassName?, arch?} }`, a Kubernetes namespace (see below), or `{ "smol-cloud": {apiKeyFile, api?} }`, smol cloud's machines under one account, with the key in the file `apiKeyFile` names, an absolute path. `api`, optional, is the provider's URL, `https://api.smolmachines.com` by default, and is `https`, or `http` only to a loopback address, as the key rides on every request. The host runs each command in a smol cloud machine through the provider's exec API, so every stdin it gives one, a template's setup script, a tailnet join's key and an `exec --stdin` included, reaches the provider in an exec request's body. That body holds at most a MiB as JSON encodes it, so a larger stdin reaches the guest's tmpfs first, in pieces that each fit, and the command reads it from there. A smol cloud host names each machine `cbx-<host id>-<instance>`, so its `id` is at most 26 characters, and it lists only what carries its own ID: run one host per account, or give each host of an account its own ID. At each check it deletes only the machines it made that the control plane retired there: one whose row is gone, or whose create failed or moved to another host, as one whose answer was lost and that landed late. A checkpoint the provider holds through its machine, such as one a capture whose answer was lost left, goes at the machine's next start or its `delete`, unless a checkpoint row keeps it. smol cloud refuses to delete a checkpoint whose capture still runs, so a delete it refuses waits for the checkpoint to rest and is sent once more, inside its step's bound. smol cloud keeps such a checkpoint while a machine restored from it lives, so a `delete` that meets one deletes the machine, answers `Internal` naming the checkpoint, and runs again at each check until the checkpoint goes too. A record in the provider's lists it can't read fails the list only when it is the host's own, by its name or its machine's, and is skipped otherwise, logged once. The host waits at most 30 seconds for the provider's answer to a read, a minute to a change, and 5 minutes to a start, stop, branch, resize, capture or the head of an exec, which it answers once the machine settles, and takes a request unanswered by then as one whose answer was lost, as it does a 5xx whose body is no problem of smol cloud's own, `code` and the `status` it answered, such as a gateway's. A 429 is waited as its `Retry-After` asks, in seconds or until an HTTP date, at least a second and at most 30, a wait outside the request's own bound, and the request sent again, six sends in all; one refused so at the sixth fails `Internal` saying smol cloud asked to be waited out. Its room, as `capacity` reads it, is the account's limits on running machines and on machines kept, with the vCPUs and RAM its running machines hold, for the whole account. The host reads the most the account's plan gives one machine when it starts, and offers the size classes within it: `small` and `medium` on an account without a card, whose most is 4 vCPUs, 16G of RAM and a 200G disk. It refuses to start if it can't read the plan. Placement passes the host over for a class it doesn't offer, so a create no host offers, or one given `--host` there, fails `Unsizable` naming the classes, before anything is recorded. A resize to such a class fails `Unsizable` too. Each make, a fork's included, reads the plan again and refuses `Unsizable` sizes past a plan changed since the host started, before it asks smol cloud, but inside the step, so the create's row rests failed with that error, as a failed make's does; placement sees such a change only once the host restarts. A create smol cloud refuses with HTTP 422 for its sizes fails `Unsizable` too. Any other refusal with HTTP 422 of a create, a start or a capture is `Capacity` only when the account then holds the machines its limits allow, running or kept, and `Internal` otherwise or when that read fails, as smol cloud answers 422 to a request it won't take as well; so a 422 to a body smol cloud won't take while the account is full reads `Capacity`, with smol cloud's detail, and moves a create on to the next host. A stop or delete it refuses is `Internal`, and a resize it refuses with 400 or 422 `Unsizable`. A create or a restore gives the machine no idle stop where the plan, as that make reads it, allows one always on, else a day's. A fork answers its source's idle stop, as smol cloud copies it onto the fork. smol cloud refuses to delete a machine while a fork of it lives, so a `delete` of a fork's source stops it if it runs and answers `Internal` naming the fork and saying to delete it first. The host names the fork as clankerbox does once it was handed that machine since it started, by its make, a search for it or a read of its state, as the control plane's check reads each machine's, and keeps that name in memory alone; a fork it hasn't read since a restart it names `cbx-<host id>-<instance>`, smol cloud's name for it, until a check reads it; and a fork made by hand at smol cloud by that machine's own name, or its ID, as one it didn't make. The machine reads `failed`, with `desired` `deleted` and that error, and `deleting` while a check runs the delete again, as each check does until the fork is gone, each check four requests to smol cloud: a read of the machine, its `DELETE`, a list of the account's machines, which finds the fork, and a read of the machine again, with a stop if it runs. Meanwhile the source is stopped, which smol cloud's price list (`GET /v1/pricing`, and its pricing page at https://smolmachines.com/pricing) bills for its disk alone. The host warns of it once, and logs it at debug at the checks after, until it restarts. The host publishes each machine's port 22 at the provider, which its tunnel and a kernel-mode tailnet join need, and whether the provider's `hostPort` for it answers from outside is not settled; sshd there takes keys only. A client reaches it through the host's relay on `listen.address`, which dials the provider's tunnel with the account's key, so a client holds no smol cloud credential.
- A smolvm host admits machines up to its RAM budget: physical RAM less smolvm's own reserve for the host, 6% of it, but at least 8 GiB and at most a quarter. That is at most 94% of it, below `smolvm.slice`'s cap of 97% (see Install), which leaves room for each VM's own memory beside its guest's.
- `machinePorts: {first, last}`, optional, is the range machines' SSH ports come from, 10000–19999 by default; `listen.port` lies outside it. A host refuses to start with machine ports in its box's ephemeral ports: on Linux the box's own `net.ipv4.ip_local_port_range`, read as the host starts, or the default 32768–60999 where it can't be read, and 49152–65535 on macOS. A Linux box set to hand out every port from 1024 up, as `1024 65535`, leaves machines only the privileged ports below 1024: narrow its range first, as with `sysctl -w net.ipv4.ip_local_port_range="32768 60999"`, and keep it across a boot with the line `net.ipv4.ip_local_port_range = 32768 60999` in a file under `/etc/sysctl.d/`. A smolvm machine's VM publishes its own port at each boot, so its host can't hold the port while the machine is stopped: a `start` whose port another program has taken since answers `Capacity`, naming the port, and records nothing on the VM: free the port and ask again. A program that takes it in the moment between the host's check and the boot fails the boot `Internal` with smolvm's own words instead.
- `tailnet: true`, optional, says the host can join its machines to the tailnet: placement puts a machine that requests the tailnet only on such a host (see Joining machines to the tailnet). The host holds no tailnet credential: the control plane sends a key with each join.

A boat host drives one boat account:

- `apiKeyFile` names the file holding the account's API key, and `api`, optional, is boat's API, `https://boat.dev/api/v1` by default, and is `https`, or `http` only to a loopback address, as the key rides on every request. `environment`, optional, names the boat environment each create, a clone's and a restore's included, is made in, the account's default unless set. A fork of a running machine goes through a save and a create, so it is made there too; a fork of a stopped one stays in its source's. Set it when the key is limited to environments that don't include the default, which boat refuses at each create, `api_key_sandbox_forbidden`. The host still makes every sandbox with no account secrets, whatever the environment passes. The host waits at most 30 seconds for boat's answer to a read and a minute to a change, and takes a request unanswered by then as one whose answer was lost. A 429 whose code doesn't say the account has no room, one with no code included, is waited as its `Retry-After` asks, in seconds or until an HTTP date, at least a second and at most 30, and the request sent again, six sends in all.
- The host labels each sandbox it makes with its `id`, and lists only those, so give each host of an account its own ID. It sends each create and fork under the Idempotency-Key `cbx-<host id>-<instance>`, so no two hosts and no two creates share one. When a create's answer is lost, the host looks for the sandbox by its labels before it sends the create again, under the same key, three sends in all; boat counts a start for a create it refuses because one under its key is still in progress, so on that refusal the host waits for the sandbox to be listed instead of sending the create again. At each check it deletes only the sandboxes the control plane retired there. Its room is the account's limit on active sandboxes and the starts boat counts per minute, hour and day, which `capacity` reads for the whole account, so two hosts of one account each count the other's machines too.
- Its one base image is `ubuntu-24.04`, Ubuntu 24.04 on x86_64, so `"bases": { "ubuntu": "ubuntu-24.04" }`. Any other image a base names is a saved snapshot of the account, by its name.
- The host offers the size class of each machine type the account's plan offers, as `GET /limits` lists them when the host starts: `small` is boat's `small`, `medium` its `default`, `large` its `large`, and `xlarge` its `xlarge` on the plans that offer it. A type the plan stops offering is refused `Capacity` at each create, which moves the create to the next host, until the host restarts and reads `/limits` again, as it must to offer a type the plan starts offering.
- A stopped machine changes type on boat's next start of it, which the resize spends and stops again; one boat starts at its old type is stopped again, and the resize fails `Internal`. boat counts every start, and a start within minutes of a stop gives back the same machine and counts none. A start whose answer was lost reads the sandbox until it rests and sends its resume again only while boat holds it stopped, three sends in all; a resume of a sandbox that already runs counts no start.
- A make, and a start that boat gives a new machine, wait for boat to copy every file of its snapshot onto the disk (`hydrated`) before the host prepares the guest or joins it to the tailnet. boat runs a sandbox before then, and programs started meanwhile have been seen to lose the sockets they made, the guest's `tailscaled` among them. A clone of a large build, or a start of a machine with a large home, waits for all of it, inside the step's 10 minutes (see below): a make that runs past them fails and its machine is deleted, and a start that does fails with the sandbox left running at boat until the next `start`, which finds it restored, or a `delete`, which waits for the restore to end.
- A checkpoint is a saved snapshot, `cbx-<instance>`, of a running or stopped machine's disk. A fork of a stopped machine is boat's fork of it, an exact copy; one of a running machine is made from a fresh saved snapshot of it, `cbx-<the fork's instance>`, which the host deletes once the fork is ready, as boat's own fork of a running sandbox reads its newest automatic snapshot, up to a minute old. boat's save of a running sandbox can take minutes, and copies its files one by one: it holds no memory, skips `/tmp`, `/var/tmp`, `/var/cache`, `~/.cache` and Docker's images and containers, keeping Docker's volumes, and a write made while it runs may or may not be in it ([what's saved](https://docs.boat.dev/snapshots/whats-saved)). Such a fork, and a capture of a running machine, wait up to 2 hours for boat's save, as a total cap since nothing boat shows moves while a save runs. boat's save time varies by more than three times on the same data: measured live on 2026-11-21, a large sandbox holding 90 GiB of random data saved in 694 s, 906 s and 2807 s. A fork or capture whose save outlasts the cap fails saying boat is still saving; asking again starts a fresh save, which may succeed, and the save left running is billed as a snapshot until the source's next start or `delete` deletes it, one more for each attempt that also runs out. Only the save's request and the fork's create and fill are provider calls, each run whole within 10 minutes; the wait between them is reads, which a later request for the machine and the host's stop cut at once. A save so cut goes on at boat: when the control plane sends the same step again, under the same machine, it waits for that save rather than saving afresh; a new `fork` is a new machine, which saves afresh so its copy holds every write before it was asked; and otherwise the source's next start or `delete` deletes it. boat deletes a snapshot only once it is saved, so a `delete` of a machine that one is still being saved from removes the sandbox, then fails naming the snapshot, and runs again at each check until boat has saved it and it goes; a start that meets one leaves it to the machine's next start or `delete`. boat also answers a create from a snapshot still saving with a sandbox, so the host makes nothing from a save until it reads `ready`. The host finds each snapshot through the machine it was saved from: the machine's next start and its `delete` unsave each of its snapshots no checkpoint row keeps. A `delete` looks once the sandbox is gone, so it finds a save that landed meanwhile too, since boat keeps a snapshot past its sandbox. boat's snapshots carry no labels, so names of that shape, `cbx-` and 32 hex digits, are reserved: a snapshot of your own of a machine a host made, so named, is unsaved with it; any other name is left alone. A saved snapshot the host can't read fails its list only when its name is of that shape.
- Every sandbox is made with no account secrets, no command history, no idle stop and no expiry, though boat may still stop a sandbox that fails, which then reads stopped. Setups and commands reach the guest over SSH from the host, never through boat's API. The host keeps its own SSH key in `stateDir`, in a folder and a file its user alone can read, and refuses to start, saying how to mend it, when it finds either open to its group or others, as OpenSSH refuses such a key at every command.
- A boat guest's sshd also answers on boat's public address, with key-only login. clankerbox never hands that address to a client, which reaches the machine through its host, and can't close it, since boat resets a guest's firewall rules on every start.

An agent-sandbox host drives one Kubernetes namespace through the API server, as a service account:

- `namespace` names it. `api` is the API server, `https://kubernetes.default.svc` by default, as a pod in the cluster reaches it; `tokenFile` and `caFile` are the service account's token and the cluster's CA, by default the files Kubernetes mounts in a pod, under `/var/run/secrets/kubernetes.io/serviceaccount`. The host reads the token again at most a minute after it last did, as Kubernetes rotates a pod's, so a token from `kubectl create token` lasts only as long as it was made for. A host that can't read either file, or finds no `agents.x-k8s.io/v1beta1` served, or can't list the namespace's sandboxes, claims, pods and volume snapshots, refuses to start, saying which.
- A machine is a Sandbox, `cbx-<host id>-<instance>`, whose pod mounts a persistent volume claim, `cbx-<host id>-<instance>-disk`, that the host makes and deletes itself, of `storageClass`, the cluster's default unless set, which has to take volume snapshots, as a fork and a checkpoint are one. The disk keeps `/usr`, `/etc`, `/var`, `/home`, `/root`, `/opt`, `/srv`, `/mnt` and `/media`; the rest of the guest's root is read-only, but for `/run` and `/tmp`, which start empty at every boot, and a write there fails rather than vanish at the next stop. A make from an image runs a pod of the image once, as root whatever user the image names, which copies those directories onto the disk, and refuses an image that isn't usr-merged, whose `/bin`, `/sbin` and `/lib`s are directories rather than links into `/usr`, or that holds another directory at its root, such as `/app`, as `Invalid`: a base is a Debian 12 or Ubuntu 24.04 image, or one built on them. The guest then runs `debian:trixie-slim`, pinned by digest, whose links resolve into the disk's `/usr`, so the base's own image is never pulled again, and a stopped machine starts whatever its registry holds. A cluster whose nodes can't reach Docker Hub mirrors that image by its digest, as the nodes' container runtime reads it. Only the base's files reach the disk: its `ENTRYPOINT`, `CMD`, `ENV`, `WORKDIR` and `USER` are dropped, so a guest boots clankerbox's init as root with none of them. `runtimeClassName`, optional, runs each guest, and the pod that fills a disk from an image, under a runtime class, such as gVisor's `gvisor`. Each of those pods runs only on nodes of `arch`, `amd64` unless set, by their `kubernetes.io/arch` label, as a disk holds binaries of the architecture it was filled on; the base has to offer it.
- Every guest is a container: it shares its node's kernel, its init starts its sshd at each boot and on its stop sends every process `TERM` and waits up to 30 seconds. A machine whose container exits, or that its node kills for its RAM, reads `stopped`; its next `start` boots it again. A machine's vCPUs and RAM, its class's, are what its pod requests and is limited to alike, and its disk grows where its storage class allows it, else `Unsizable`. A disk's resize answers once the cluster has grown the volume to the new size, or has expanded it to that size and left only its filesystem to grow at the next start, as `allocatedResourceStatuses` reads on Kubernetes 1.34 or later, within 5 minutes, and fails `Unsizable` where the cluster's resizer gives up on that size; an earlier size it gave up on doesn't stop a later one.
- A checkpoint is a `VolumeSnapshot`, `cbx-<host id>-<instance>-checkpoint`, of a running or stopped machine's disk, after `sync` in a running guest, which the storage's CSI driver takes as its volume is in use, crash-consistent where the driver documents it so, and a restore is a claim the cluster fills from it. A fork snapshots its source's disk the same way, `cbx-<host id>-<instance>-copy`, restores its own disk from that, and deletes the snapshot once the fork runs. The source runs or rests on untouched, and the copy's time is the driver's: a copy-on-write driver takes seconds, and one that copies the volume takes longer as the disk grows. A checkpoint an older host made, a claim of that name, still restores, through a snapshot of it. The pod that fills a disk from an image requests 100m of CPU and 128 MiB of RAM, limited to 1 vCPU and 512 MiB, so a namespace whose quota counts compute takes it without a `LimitRange`. A checkpoint lives in the cluster apart from its machine, named for its row, so the row's delete deletes it.
- A pod the cluster schedules nowhere for 5 minutes, long enough for a node autoscaler to add a node, fails its make or start `Capacity`, as does a claim or pod that a `ResourceQuota` of the namespace refuses, which moves a create to the next host. Its room, as `capacity` reads it, is each quota of the namespace.
- The host runs each command through `pods/exec`, and relays each client's SSH through `pods/portforward`, so a client reaches the guest without holding any of the cluster's credentials, and the API server carries every session's bytes.
- A machine that requests the tailnet runs `tailscaled` in its guest, which needs a TUN device, so its pod alone asks for the `NET_ADMIN` capability, and the guest's init makes `/dev/net/tun`, as containerd lets a container. A machine that doesn't request it gets neither. A cluster whose policy refuses `NET_ADMIN`, as Pod Security's `baseline` and `restricted` levels do, refuses that machine's pod, so its create fails at once, `Internal` with the cluster's reason; on a host with `tailnet: true` the cluster has to allow it.
- Each guest and each pod that fills a disk reaches only the internet and the cluster's DNS, and nothing reaches it but the kubelet's exec and port-forward, by a `NetworkPolicy` the namespace's operator applies, as agent-sandbox gives a Sandbox none of its own. The host doesn't check for one, and a network plugin that enforces no policy, unlike kind's, leaves the pods open. Kubernetes always allows a pod's traffic to and from its own node, whatever a policy says, so no policy keeps a guest from its node's kubelet, its host-network pods or the services its node serves; where that matters, isolate the nodes apart, as with a firewall on each. This one, which `cluster.sh` applies, keeps a guest from the cluster's pods, services, other nodes and cloud metadata, so a cluster whose ranges differ, or a guest that needs a private registry or proxy, takes its own `except` and rules:

  ```yaml
  apiVersion: networking.k8s.io/v1
  kind: NetworkPolicy
  metadata: { name: clankerbox-guests, namespace: clankerbox }
  spec:
    podSelector: { matchExpressions: [{ key: cbx-host, operator: Exists }] }
    policyTypes: [Ingress, Egress]
    egress:
      - to:
          - ipBlock:
              cidr: 0.0.0.0/0
              except:
                [10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16]
      - to:
          - namespaceSelector:
              { matchLabels: { kubernetes.io/metadata.name: kube-system } }
            podSelector: { matchLabels: { k8s-app: kube-dns } }
        ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
  ```

- As boat's, it labels what it makes with its `id`, `cbx-host`, and lists only that, and reads, changes, copies and deletes only what carries its labels for the instance, each change and delete bound to the UID it read, so an object it didn't make under a name it would use, or one made in its place since, is left alone. Kubernetes mounts a claim by its name alone, so the host checks its own disk is there before it boots a guest, and its claim before a copy fills it, but a claim deleted and made again in the seconds between can still be mounted: give the host a namespace of its own, where nothing else may create or delete claims. It keeps tombstones in its `stateDir`, sweeping what of a deleted instance lands later. A host in the cluster keeps its `stateDir` on a volume that outlives its pod.

smol cloud and boat bill each provider call a step makes there, a make, start, stop, delete, resize or capture, so each provider call runs whole, its requests and its polls together. A later request for the machine, and the host's stop (see Deploy), cuts the step short as on any runtime, but only once the provider call in flight has ended. A provider call still running after 10 minutes fails the step `Internal`.

```sh
clankerbox-host --config /etc/clankerbox/smolvm-1.json
```

The host exits 130 on SIGINT or SIGTERM and 1 when it fails.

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
- `hosts` is in placement order: a create goes to the first that offers its base and has room, and a create from a template to the host that built it. A create or a template build that names a host goes to that host alone.
- `draining: true` on a host passes it over when placing a new machine, and leaves what it runs alone. A fork, a restore or a clone of a template build still goes to the host that holds its source, draining or not.
- `stateDir`, relative to the config, holds `server.db`. One process holds it at a time.
- `tailnet: {oauthClient: {id, secret}, tags, buildTags?}`, optional, is the tailnet machines that request one join, through hosts with `tailnet: true` (see Joining machines to the tailnet). The control plane mints a key with the OAuth client for each join, for `tags`, and for a template build's builder for `buildTags`, or `tags` without them, so the tailnet's policy can grant a build what it grants no machine, or the reverse. The client needs the `auth_keys` scope and every tag; its secret never leaves the control plane. Without it, `create --tailnet` and a build of a template file with `tailnet: true` fail `Invalid`, before anything is recorded, and a machine that requests the tailnet otherwise, a clone, fork or restore, fails each join, saying the control plane has no tailnet.
- `authorizedKeys`, relative to the config, is a public-key file, such as an `id_ed25519.pub`, or several concatenated: each line that isn't blank is `<type> <base64> [comment]`, so a private key or any other file is refused. The control plane reads the file as it starts and sends the keys with every template build's setup and every create that clones a template's build, and the host installs those it lacks for the login user once the setup exits 0 or the clone is made. A template's build holds the keys its setup was sent, and a clone of it adds any key it lacks, so a key added since the build reaches it, and one removed since stays. A create from a base gets none, and a fork or restore of a checkpoint only those its source had. The keys are never stored or logged. To change them, edit the file and restart the control plane: machines made after it take the new set, and those made before keep theirs.
- `hookTimeout`, a whole number of seconds above 0, is how long a machine's guest hook may run before its stop or delete (see Writing a setup), 120 unless set.
- To add a host, add its line and restart the control plane. Machines keep running through the restart, and clients need nothing.

```sh
clankerbox-server --config /etc/clankerbox/server.json
```

The control plane exits 130 on SIGINT or SIGTERM and 1 when it fails. It stops at once: a write it began commits whole, a request still open, an `exec` or a held read, is cut as a crash would cut it, and one that comes while it stops reaches no host and answers 503 at once, until the requests the stop cut have ended, milliseconds later, and then meets its connection closed, unanswered. It then closes every connection it still holds, one whose request never finishes arriving included, so no client holds its stop, and a mutation it cut or turned away answers `Unavailable` saying it may have run, and a read `Unavailable`, which a wait reads on through until it is back. A client reads a reverse proxy's 502, 503 or 504 in front of the control plane the same way. Its log holds what an operator acts on: a host that stops answering, with what its HTTP client said, its URL included, and answers again, a step a host refuses, a request that answers `Internal` or fails as no action declares, a loop, recheck or build that fails, and an expiry. A client never reads a host's URL: a request that meets a host with no usable answer is `Unavailable`, saying `host <id> didn't answer` and why, such as a status the host contract doesn't declare, or `host <id> is stopping` for the 503 a host's server answers while it stops. Each line of a machine's or checkpoint's own work names it, and the step it follows. An answered request, a refusal or a path no route takes included, logs at debug, which `--log-level debug` shows, and a request its client abandons or the stop cuts logs nothing.

### Upgrading from 0.47

Upgrade the control plane, every host and every client together, as each refuses a peer of another `major.minor`. Machines, checkpoints and template builds carry over, but template builds no longer move between hosts.

Coming from 0.46 or older, first follow the upgrade notes of each release in between, in its README: [v0.47.0's README](https://github.com/gjermundgaraba/clankerbox/blob/v0.47.0/README.md#upgrading-from-046) holds those from 0.42 to 0.46, and links to the older ones.

- `resize` of a running machine reboots it on every runtime: it is stopped, resized and started again. smolvm and smol cloud grew a running machine live in 0.47, keeping its memory and processes, and Tart, boat and agent-sandbox refused it.
- The Sandbox Agent and Amp orb providers are gone, and no release after 0.47 publishes them. Their 0.47 packages stay on npm and work only with a 0.47 control plane, so move a program built on either to the SDK before upgrading.
- A create or a template build takes only a base its host's config names. An image reference, a base with a `/` such as `docker.io/library/ubuntu:24.04`, which smolvm, smol cloud and agent-sandbox hosts took, is refused `NotOffered`: add the image to each host's `bases` under a name, pinned by digest, and create from that name. A template whose file names one is refused the same way at its next build, so name a base in it; its builds made before still clone, and a machine made from an image reference keeps running, stopping and starting as it was. A base's name may now hold a `/`.
- A smolvm or Tart host refuses to start while its config still sets `runtime.smolvm.builds` or `runtime.tart.builds`, failing `Invalid` and naming the key. Remove the setting before restarting the host. The S3 bucket it named is no longer used, and you can delete it.
- Each template build stays on the host that built it, and every clone of it runs there. The copies other hosts downloaded are deleted by those hosts once the control plane upgrades. To clone a template on another host, build it again there with `template build --host`.
- A smolvm or Tart host stopped during a fetch for the upgrade leaves its partial download behind: remove any `checkpoints/*.fetching` directory under a smolvm host's `stateDir`, and `cbx-fetching` in a Tart host's Tart home, `~/.tart` unless `TART_HOME` sets it.
- Sizes are named size classes, fixed in the SDK, as `--size` under Use the CLI lists them. `create`, `fork`, `restore` and `resize` take `--size` in place of `--cpu`, `--ram` and `--disk`, which are gone, and a template file takes `size:` in place of `cpu:`, `ram:` and `disk:`, so a file that names those fails its next build until it names a class. In the SDK, `buildTemplate`, a create from a base and `resizeMachine` take `size` in place of `cpu`, `ramMib` and `diskGib`, a create from a template, `forkMachine` and `restoreMachine` take an optional `size`. Nothing for an operator to set: each host offers the classes its runtime gives, as `hosts` lists under `SIZES`, and smolvm, Tart and agent-sandbox hosts no longer limit a machine's sizes otherwise.
- The SDK's `client.ensure` is gone, with `EnsureOptions` and `EnsureError`. A program that used it reads the machine with `getMachine` and then starts, restores or creates it itself.
- The SDK no longer exports `Sizing` or `sizedBy`, as no action takes a machine's sizes field by field: name a size class, and read a class's numbers from `sizeClasses`.
- The client's methods are named and typed as the actions are: `hosts`, `capacity`, `tokens` and `templates` are `listHosts()`, `getCapacity()`, `listTokens()` and `listTemplates()`, and `create(name, spec, { labels })` is `createMachine({ ...spec, id: name, labels })`. `Client.Calls`, `Client.CreateOptions` and `Client.WaitErrorOf` are gone, as a waiting method fails with any `ClankerboxError`, and an error's `located` method is the function `located(error, where)`.
- `Client.make` no longer takes `pollEvery`: every wait holds its reads on the control plane and reads again as each answers. `getCheckpoint` and `getTemplate` take `holdSeconds`, as `getMachine` does.
- The SDK no longer exports `MachineName`: a machine's name is a `Name` on every runtime, and one that begins `image-seed` or `init-bake` is no longer refused. A smolvm host names each VM it makes `cbx-<name>-<instance>` in `smolvm machine ls`, and a machine made before keeps its name. Let each make settle before you stop a smolvm host for the upgrade: one cut by the stop leaves its VM under the old name, which the upgraded host doesn't find, so its row reads `missing` and the VM stays until you delete it with `smolvm machine delete`.
- A copy, a clone at a larger class and a resize now take only a class with at least their source's RAM and disk. A smolvm, Tart or boat copy or resize that shrank RAM, and a boat fork or resize to a smaller type, are refused `Unsizable`.
- Machines, checkpoints and builds keep the sizes they were made at. Those whose sizes are no class show no `size`, and keep running, stopping and copying at those sizes; a resize of one names a class with at least its RAM and disk. A resize recorded under 0.47 to sizes that are no class, not yet done when the control plane upgrades, fails `Unsizable`.
- `template get` no longer lists a build's copies or its image. A build whose host lost its copy shows the error on the build.
- An agent-sandbox host refuses to start while its config still sets `runtime.agent-sandbox.guestImage`, failing `Invalid` and naming the key. Remove the setting before restarting the host: every guest runs the `debian:trixie-slim` digest the release pins, so a cluster that pulled another image mirrors that digest on its nodes instead.
- A smol cloud host refuses to start while its config still sets `runtime.smol-cloud.ttlSeconds`, failing `Invalid` and naming the key. Remove the setting before restarting the host. A machine it made before with an expiry keeps it, and smol cloud still deletes it when it expires.
- A smolvm host refuses to start while its config still sets `runtime.smolvm.ramBudgetMib`, failing `Invalid` and naming the key. Remove the setting before restarting the host: it always admits machines up to the RAM budget it computes from physical RAM (see Run a host).
- An agent-sandbox host refuses to start while its config still sets `runtime.agent-sandbox.unschedulableSeconds`, failing `Invalid` and naming the key. Remove the setting before restarting the host: a pod the cluster schedules nowhere now fails `Capacity` after a fixed 5 minutes, up from 120 seconds by default.

## Use the CLI

The client config is `$XDG_CONFIG_HOME/clankerbox/config.json` (`~/.config` when unset), or `--config PATH`:

```json
{
  "url": "https://100.64.0.1:8484",
  "token": "laptop.token"
}
```

For HTTPS, `token` names the client credential file relative to the config. For a local connection, use a socket instead. See [Management access](#management-access).

A machine made from a template's build, and a fork or restore of one, is logged in to as `admin`, with the keys of the server config's `authorizedKeys`. A create from a base gets no keys, and only smol cloud, boat and agent-sandbox prepare it, creating `admin` and installing sshd as a build's setup does: on smolvm, whose images lack both, it has no `admin` and no sshd, and on a Mac it has the base's own `admin`. A machine shows an `SSH` login only once its host has read it an SSH host key, so one without sshd shows none, and `exec` reaches it.

```sh
clankerbox create dev --template web       # waits until it runs, prints dev
clankerbox create review --base macos --runtime tart --size large
clankerbox machines
clankerbox get dev
clankerbox ssh dev -- uptime
ssh dev.cbx                                # plain OpenSSH, scp and rsync work too
clankerbox exec dev --user admin -- uptime # through the host, no SSH; --env, --stdin and --timeout
clankerbox stop dev
clankerbox stop dev --capture snap --expires 7d  # captures it too, after the stop
clankerbox resize dev --size large
clankerbox start dev
clankerbox fork dev dev2
clankerbox fork dev big --size xlarge      # a copy of a larger size class
clankerbox checkpoint capture dev base --label app=web --expires 30d
clankerbox checkpoint list --label app=web
clankerbox restore base dev3 --label app=web
clankerbox machines --label app=web
clankerbox delete dev3
clankerbox checkpoint delete base
clankerbox hosts                           # for an operator: each host, its state, runtime and versions
clankerbox capacity                        # for an operator: each host's resources and limits
```

`clankerbox COMMAND --help` gives each command's rules, from the same text as the SDK's actions. What follows is only what the help doesn't say:

- A name is unique across every host, per resource type. A checkpoint's name doesn't begin `built-`, which the control plane gives template builds' copies.
- `create` makes a machine from a template's build (see Templates), or from `--base` with `--runtime` and `--size`, and `--tailnet` joins it to the tailnet (see Joining machines to the tailnet). A draining host refuses a create from a base `NotOffered`, and a host that doesn't answer gives `Unavailable` when it could have taken the create.
- A command waits until the machine rests, and goes on waiting through a short restart of the control plane. A request whose reply hadn't come by its `--timeout` may have run.
- The size classes are boat's machine types, fixed in the SDK. Each host offers those its runtime can give: every class on smolvm, Tart and agent-sandbox, and on smol cloud and boat those the account's plan has, as `hosts` lists under `SIZES`. A machine, checkpoint and build show their class as `size`, and none when their sizes, as an older release made them, are no class.
- smol cloud copies only a running machine, and its only copy of a stopped machine's disk, an export, leaves storage in the account that no tool can delete, so for a `fork` or `checkpoint capture` its host starts a stopped source, copies it and stops it again, one copy of a source at a time. The source reads stopped before and after, but its disk sees that boot's writes, and it bills compute and holds one of the account's running machines meanwhile. smol cloud won't delete a machine while a fork of it lives, even one since stopped and started, seen live on 2026-11-21, so a `delete` of such a source finishes only once its forks are deleted. A stopped smol cloud machine is also the least durable place to leave work, as smol cloud keeps only what a stop saved, outside `/workspace`, through the loss of its node, and nothing tells you when that happened.
- smolvm checkpoints and boots a running machine twice to copy it. Its copy of a stopped machine is packed and unpacked whole, holding the root filesystem and `/workspace` alone, leaving smolvm's volumes and layer cache behind, in a helper VM of up to 4G of RAM outside the RAM budget. Every smolvm copy, of a running or stopped machine, a capture of either, a restore of each and a `stop --capture`, runs on KVM in CI's `smolvm` job. Tart's copy of a running machine has never run on a Mac.
- A `start` or `stop` fails `Superseded` when a later request for the same machine asked for something else before it got there. `delete` waits until the machine is gone, and nothing supersedes it. The control plane checks every machine every 30 s: one its runtime stopped while asked to run rests `failed` until a `start` boots it cold (see SDK), and one that runs while asked to stay stopped is stopped again.
- A `resize` of a boat machine changes its type, which spends a start (see Run a host). A running machine's stop for a resize ends its execs and runs its stop hook, its start counts in `boots`, and one that finds no room rests `failed` with `Capacity`. smolvm grows the guest's filesystem at the next boot, smol cloud grows the disk at the provider, boat gives the disk of the type, and on a Mac the base's Tart guest agent grows APFS at the next boot. A resize keeps what the runtime gave when its host stops during it, which the machine's sizes then show, and answers at the machine's next rest under any later wish but a delete, as each runs after it.
- A create, fork or restore that fails keeps its row for a day. A machine's delete that fails runs again at the next check. A create that a host had no room for moves to the next host only when the control plane hasn't restarted since it took the create.
- A create or restore from a checkpoint its host no longer holds, such as one whose files were removed by hand, answers `Missing` naming the checkpoint, and the checkpoint then reads `failed`: delete it. A create from a template whose build's copy is gone so fails, and the build shows the error: build the template again.
- A request on a machine whose host can't be reached stays saved, and its wait reads on, failing `Unavailable` once the host has been unreachable for two minutes; it acts once the host answers. A capture on such a machine reads `capturing` until the host answers, so `checkpoint capture` waits that long, or until its `--timeout`.
- A machine being deleted can't be captured or forked: either answers `NotFound`.
- A checkpoint is `ready` until its delete begins, and a delete that fails runs again. A failed capture is kept a day, with its error under `ERROR` in `checkpoint list`, as `machines` shows a failed create.
- `exec`, beyond its help and the SDK's `ExecRequest` and `Executed`:
  - `--user` runs the command through the guest's `sudo`, with that user's groups and home as a login would have them, on every runtime, so the guest needs `sudo` for it. On a smol cloud machine the command and its stdin reach the provider (see Run a host).
  - A secret is safest on stdin, which no command line shows, then as `--env NAME`. The arguments and `--env` values reach the guest on the stdin of its `/bin/sh`, which hands them to `env`, so the guest's `ps` shows the `--env` values on `env`'s command line for the instant before it runs the command, and the arguments on the command's line while it runs. A `VALUE` given on the client's command line shows in its process arguments to every user of its computer.
  - A command cut short, by its `--timeout`, by its request ending or by its host's stop, is ended in the guest with what it started, on every runtime. The host finds its processes by a random mark, `CLANKERBOX_EXEC`, in the environment of the command and all it starts, and by descent from the launcher that runs it, reading every process's arguments and environment as root, so it also ends any process whose own arguments hold the mark. It sends TERM, then STOP and KILL to what is left, and confirmed nothing left of 2,000 sleeping processes on a 1 vCPU guest. A command that outgrows its guest can outrun that end, which then answers `mayStillRun`. A process that cleared its environment, as a nested `sudo` does, is missed if its parent ended before the end found it. A command that exits on its own leaves running what it started, and a host killed outright ends nothing.
  - The guest needs `/bin/sh` and `env` for every exec, and `awk` and `date` to end one, with `grep` and `xargs` on Linux and `ps` on macOS. A command whose name holds `=`, or is a lone `-`, answers 127, as `env` reads the first as a variable and the second as `-i`.
- `--label` tags a machine or checkpoint on `create`, `fork`, `restore`, `checkpoint capture` and `stop --capture`, and a copy takes only the labels its own request gives. A resource takes at most 16 labels; a key is a name like a resource's, and a value up to 63 characters. A key that isn't a name is refused `Invalid`, naming it, before anything is sent.
- `--expires` deletes the checkpoint at the control plane's next check after it passes; `checkpoint get` shows `EXPIRES`.
- `ssh` pins the machine's host key and logs in as `admin`. `get` shows the login under `SSH` while the machine runs, and while its host can't be read (`STATE` `unknown`), if it was last read running and is asked to run still, as its VM may run then; a machine with no host key on record has none, and `ssh` answers `WrongState` saying so. The control plane can't tell whether a client reaches a host it can't, so it shows the login; where the runtime's endpoint is the host's relay, as on Tart, smol cloud, boat and agent-sandbox, a host that doesn't answer leaves that login dead too, as the relay runs in the host. So `ssh` and `ssh-proxy` give up on an endpoint that hasn't connected and sent its banner within 15 s of the dial, which follows a read of the machine, itself up to 10 s on a host that doesn't answer: `ssh` with ssh's own `Connection timed out during banner exchange`, naming the address, and `ssh-proxy`, and so an ssh through the SSH config clankerbox keeps, with `Unavailable`, naming the machine and the address. That config sets no `ConnectTimeout`, as one would end ssh while the proxy still reads the machine, naming none. Once the endpoint has sent its banner, both `ssh` and that config have ssh ask a quiet endpoint whether it is there every 30 s and end the session, saying `Timeout, server not responding`, after 4 asks go unanswered, so a relay that holds a dead host's connection open ends the session within two and a half minutes, and a network that drops for less than two minutes doesn't end one. `ssh` sets them ahead of your arguments, so a later `-o ServerAliveInterval` doesn't change them; in the config, a `ServerAliveInterval` or `ServerAliveCountMax` of your own for the machine comes first and wins.
- Plain OpenSSH reaches machines as `<name>.cbx`, so `ssh dev.cbx`, scp, rsync and tools that run ssh work. A command on the default client config keeps `~/.ssh/clankerbox` with one `Host *.cbx` block, as `admin`, and ends `~/.ssh/config` with `Match all` and `Include clankerbox`, so your own entries come first and win. Each connection runs `clankerbox ssh-proxy` and `clankerbox ssh-known-hosts` for the machine's current endpoint and host key, so nothing goes stale when a port changes or a machine is recreated, and the connection goes straight to the machine's host. Both run through your login shell, `$SHELL` as of the command that wrote the file (`/bin/sh` without one), so `clankerbox` must be on the `PATH` that shell sets up, even for an app started outside a terminal. `CLANKERBOX_SSH_CONFIG=false` removes both.

### Templates

A template is a base, sizes and builds, kept by the control plane, so every client sees the same ones. A template file says how to build one, and its name is the file's: `gg-linux-dev.yaml` builds the template `gg-linux-dev`.

```yaml
base: ubuntu
runtime: smolvm
size: large
setupTimeout: 15m
setup: gg-linux-dev
```

```sh
clankerbox template build gg-linux-dev.yaml     # prints gg-linux-dev@1
clankerbox template build gg-linux-dev.yaml     # prints gg-linux-dev@2, from the file as it is now
clankerbox template list                        # each template's current build, its base, and state
clankerbox template get gg-linux-dev            # each build kept, with its base and sizes
clankerbox create box --template gg-linux-dev   # clones its current build
clankerbox create old --template gg-linux-dev@1 --size xlarge # clones that build, at a larger class
clankerbox template delete gg-linux-dev
```

- The file holds `base`, `runtime`, the runtime to build it on, which each clone of the build runs on too, `size`, a size class, and `setup`, and optionally `setupTimeout`, the host's 10 minutes by default, and `tailnet: true`, which runs the setup on the tailnet and joins each clone to it (see Joining machines to the tailnet); any other key fails the file. `template get` shows `joins` under `TAILNET` for such a build. `setupTimeout` is a duration, such as `15m`.
- `setup` is a setup script, or a recipe directory with a `setup.sh`, found from the file's directory. The client reads it and sends it with the build. The control plane holds it in memory for that build only, and never stores or logs it, so each build sends it again.
- Each build takes everything from its file and nothing from the build before it, so a file without `setupTimeout` gets the host's default even when the last build had one. Each build keeps its own base, sizes and setup timeout, which `template get` shows per build, and a template has none of its own.
- A build's ID is the template's name, `@` and its number, such as `web@2`, and `template get` follows a build that `--no-wait` left running. A build number never names two builds: after `template delete`, the next build of the name goes on from the highest number it has had, so a machine whose `TEMPLATE` reads `web@1` was cloned from that build alone, and `--template web@1` answers `NotBuilt` once it is gone.
- The current build is the newest whose copy is made, so a build that fails leaves the one before it current. An older build than those kept has its copy deleted once the creates cloning it are done. A template's state is `building` while a build runs, `ready` while its current build's copy is, and `failed` while no build is ready or the current build's host no longer holds its copy, which the build's `error` then says: a create from it then fails `NotBuilt`, and a build that ends ready makes it `ready` again.
- A control plane that restarts during a build ends it failed and deletes its builder.
- A draining host still takes clones of the builds it holds, as it takes forks and restores of its machines, and a clone whose build's host has no room fails `Capacity`. A clone boots from the build's disk, as the build stops its machine before the copy, so no process of the build's runs on in it; on smolvm, where an older release's clone resumed a parked base in a few hundred milliseconds, a clone now boots, which takes as long as a boot of the guest.
- A build fails `Capacity` only when no host of its runtime that offers the base has room for it.
- A smolvm host keeps no parked base of a build's copy. A host that starts retires each base an older one parked, `base_<boot>_<copy>` in `smolvm machine ls`, and a base a machine was branched from goes with the last such machine. A base holds the RAM its guest touched until then, which the host's RAM budget counts, as it counts that of the VM smolvm runs while it seeds an image, and `capacity` leaves out, so `capacity` can show more free RAM than the host admits.
- A build's copy is no checkpoint: `checkpoint list` leaves it out, and `restore` can't reach it. `get` shows the build a machine was cloned from as `TEMPLATE`.

### Joining machines to the tailnet

The control plane owns the tailnet: its config's `tailnet` holds the OAuth client and tags (see Run the control plane), and a host's `tailnet: true` says only that it can join machines. A machine joins when it requests the tailnet, which is stored with it:

- `create --base ubuntu ... --tailnet` requests it. A create from a template takes the request from its build, so `--template` takes no `--tailnet`.
- A template file with `tailnet: true` requests it for its build: the builder joins for the setup, and every machine cloned from the build joins.
- A fork takes its source machine's request, and a restore its checkpoint's, which a capture takes from its machine.
- Placement puts such a machine only on a host with `tailnet: true`, and passes over others saying it `joins no machine to the tailnet`; a `--host` naming one fails before anything is recorded. A host that declares `tailnet` but can't deliver a join, such as one whose guests reach no Tailscale server, fails each join, shown in `TAILNET`, and the control plane retries it with backoff.
- A create from a base that requests the tailnet is prepared as a build's base is (see Writing a setup), so it gets `tailscale` and `tailscaled`, and on smolvm `admin` and sshd too, with no keys.

The machine joins when its guest has `tailscale` and `tailscaled` in one of `/usr/local/sbin`, `/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin` or `/opt/homebrew/bin`. Nothing else is searched, not the guest's own `PATH`, `/snap/bin` or Linux Homebrew:

- clankerbox runs its own `tailscaled` from `/var/lib/clankerbox/tailscale`, on its socket there, `tailscaled.sock`; pass it to `tailscale --socket` and to tools that ask the daemon who calls, such as Rex's `--tailscaled-socket`. It runs in kernel mode: the guest gets a tailnet interface and address, so every program in it reaches the tailnet, and only a server listening on that address or on all addresses is reachable there, never one bound to `127.0.0.1`. A check that finds it running but not answering on its socket kills it and starts it again. Leave the distribution's own `tailscaled` service off.
- It takes over the guest's DNS (`--accept-dns`), so MagicDNS names resolve, and in a Linux guest it installs no firewall rules (`--netfilter-mode=off`): smolvm's guest network lies in Tailscale's `100.64.0.0/10`, and Tailscale's rules drop that range on any other interface, the host's SSH included. A check sets both each time it finds the daemon answering. In a Linux guest a check also binds `/var/lib/clankerbox/resolv.conf`, a copy of the guest's `/etc/resolv.conf`, over that file when it is a file and no mount stands there, so Tailscale writes the bound file. smolvm writes the file beneath at every exec, and without the mount Tailscale put its own back only some of the time, which left MagicDNS names unresolved. The mount lasts until the machine stops.
- The login user, and no other user but root, may fetch the node's certificates from that `tailscaled`: `/localapi/v0/cert/<domain>` through its socket, granted by `TS_PERMIT_CERT_UID`. No operator is set, so nothing else on the daemon is open to it; reading its status is open to every local user.
- Once a create, fork, restore or start has prepared a machine and answered, the host joins it to the tailnet in a step of its own: it starts `tailscaled` from its saved state if it isn't running, and a node that needs a login gets a key. So `ssh cbx-<name>` right after `create` can fail until the join ends, while `clankerbox ssh <name>`, over the published port, works at once. The control plane mints a key for the join when it sends the step after a make or start, and after a failed join: single-use, ephemeral, preauthorized, for the configured tags, expiring in an hour, and never stored. A mint Tailscale hasn't answered within 30 seconds fails the join. The host passes it to `tailscale up` on stdin. A periodic check, and the first after a restart of the control plane, carries no key, so a node it finds signed out fails that check and the next one brings a key. A request that arrives meanwhile cuts the join short, and one that arrives before the host has the join, as while its key is minted, ends it unsent. A failed join, a key the control plane couldn't mint included, is reported in `TAILNET`, and the control plane retries it with backoff. The tailnet credentials stay on the control plane.
- The node is named `cbx-<name>`. A fork or restore kills the daemon its source left and drops the node first, so it joins as its own node.
- `get` shows `TAILNET` for a machine that requests the tailnet: while it runs, the MagicDNS name Tailscale gave the node, why the last check failed, or that the guest has no `tailscaled`, and `pending` until its host has checked it since it last started. The status is the control plane's memory only, never stored. A joined machine is checked again every 60 rechecks (half an hour at the default 30 seconds), which restarts a daemon that died; a failed one after 1 recheck, then 2, 4 and so on up to 64. A guest without `tailscaled` is checked again at its next start.
- A template build's builder joins in its make, after the base is prepared and before the setup runs, as `cbx-<builder>`, such as `cbx-building-0123456789abcdef`, with a key for `buildTags`, or for `tags` without them, so the setup reaches the tailnet: see Writing a setup. Only a build that requests the tailnet joins its builder. A builder whose join fails fails its build before the setup runs. Once the setup ends, also when it fails, the host logs the node out, so it leaves the tailnet at once, kills its `tailscaled` and deletes its state; in a Linux guest it then puts back `/etc/resolv.conf` as it was before the join, if the logout didn't. The copy holds no node, and a clone joins as its own. On Tart the host leaves the DNS as the logout left it, and logs a warning when it differs from before the join.
- Nodes are ephemeral, so a deleted machine's node goes once it has been offline a while; a machine of the same name made again before then gets a suffixed name.

### Writing a setup

A setup runs once, in a template build's machine, as the login user `admin` in its home, on a base clankerbox has prepared; the build's copy, and each clone, fork and restore of it, carry its results. The guest holds its script only while it runs, in `/dev/shm`, in memory, on Linux and in `/var/tmp`, on disk, on macOS, which has no memory-backed directory but one root mounts, and the host removes it when the setup fails, runs past its timeout or is cut short; one a host was killed holding goes with the builder, which the failed build deletes. Before the setup starts, clankerbox makes the base ready as root:

- on smolvm, smol cloud, boat and agent-sandbox, it installs `openssh-server`, `sudo`, `perl`, `ca-certificates`, `curl` and `libnss-myhostname` with `apt-get`, creates `admin` where the image lacks it, and sets `PermitRootLogin no`. An image without `apt-get` is refused: build on a Debian or Ubuntu image;
- on Tart, whose bases ship `admin`, it adds nothing of its own: each boot sets the clock and the resolvers (see Run a host);
- for a build with `tailnet: true`, it installs `tailscale` and `tailscaled` without starting them, with `apt-get` from Tailscale's repository on smolvm, smol cloud, boat and agent-sandbox and with `brew` as `admin` on Tart;
- it gives `admin` passwordless `sudo`, and installs each key of the server config's `authorizedKeys` that its `~/.ssh/authorized_keys` lacks, so a template's build holds them.

A setup that needs root uses `sudo`. It may:

- write `/etc/clankerbox/start`, run as root after each boot, fork or restore: idempotent, daemonizing what it launches, and exiting 0 once it's up. clankerbox relaunches sshd itself, before the hook runs;
- write `/etc/clankerbox/new-identity`, run when a fork or restore gets its new identity, to reset per-machine state of its own;
- write `/etc/clankerbox/stop` and `/etc/clankerbox/delete`, each run as root before its step and only while the machine runs, to finish the guest's work, such as flushing what it ships. Each runs under the control plane's `hookTimeout`, 120 seconds unless the server config sets it, so a hook bounds its own work below that. A stop keeps no memory, so nothing a hook leaves in memory survives it. A hook runs only in a guest that has taken its own identity, so a fork, restore or clone whose make ends before then runs none, while one whose `start` hook fails, later in the make, runs its `delete` as it is undone. A stop or delete of a machine that isn't running runs none, so work needed before every delete belongs in `stop` too. A hook may run more than once, and a later request may cut it short, so it must be idempotent. One that runs past its time, or that a later request cuts short, is ended as a cut `exec` is, with what it started. One that fails or runs past its time is logged on the host, and the step goes on. The host logs no node out before a hook, so a joined machine is still on the tailnet while it runs; one that isn't joined yet, or whose join failed, isn't, so a hook that needs the tailnet must fail fast without it. A template's builder runs none: a Tart or boat build stops its builder before the copy, so a stop hook's effects would land in every clone, and a builder's delete has no user work to finish.

In a build with `tailnet: true`, the setup runs with the builder on the tailnet, as its own node (see Joining machines to the tailnet), so it can fetch from tailnet services, such as credentials or a private git server, and make first clones. Whatever the setup fetches, credentials included, stays in the build: in its copy on its host and in every clone. The builder's node is logged out before its copy is made, so no clone carries it.

A service of the login user that serves TLS on the tailnet can take the node's certificate from clankerbox's `tailscaled` (see above). A clone's join comes after `/etc/clankerbox/start` has run, so the hook can't wait for the tailnet.

A create from a template's build adds each key of `authorizedKeys` that the build lacks, the same way. Put no key in root's: nothing logs in as root. A checkpoint, like a template's build, holds everything the machine had, credentials too.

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
After=network-online.target tailscaled.service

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

VMs run in their own scopes, so restarting the unit leaves them running. `KillMode=mixed` sends a stop's SIGTERM to the host alone. The host cuts each step in flight, but lets a smolvm stop it has begun finish, as a SIGTERM to that smolvm call would leave it half done. It ends the command of each `exec` in flight in its guest, as a cut does, within 15 s, then sends TERM to the runtime's exec of it and KILL 5 s later, and removes a setup's script from its guest once its end is done, within 10 s and 20 s more for the end of that removal, so up to 20 s for an `exec` and 50 s for a setup on a guest that doesn't answer, all at once; with a TERM-ignoring command in flight that its end confirmed, a stop took about 6 s. A request that reaches the host while it stops answers 503 at once, and its connection closes, so it holds the stop no time. Once what was in flight has ended, the host closes every connection it still holds, one whose request never finishes arriving included, and exits. `TimeoutStopSec=300` bounds that wait, with room for smolvm's longest stop; systemd then kills what is left. A capture the stop cuts short fails, and may leave a `checkpoint-capture-*` directory in `/dev/shm/smolvm-capture`, owned by its VM's uid, where smolvm stages a capture's RAM image and removes it as the capture ends: it holds as much of the image as was written, in RAM, outside the RAM budget. The host leaves it, as every smolvm on the box stages its captures there and the uids repeat across their inventories, so it can't tell its own from one still capturing. Remove one while no `smolvm machine checkpoint` runs on the box, as a fork, a capture and a template build each run one.

**smol cloud and boat** run in the same kind of unit, `KillMode=mixed` included, as any user that owns its `stateDir` and reads its key file, with `TimeoutStopSec=660`. A stop ends the command of each `exec` in flight as a smolvm host's does, but waits for each provider call in flight, a sweep's deletes included, which runs whole for up to 10 minutes (see Run a host), so `TimeoutStopSec` must be above that. A host systemd kills mid-step leaves the step's calls to the provider part done, and once the host is back the control plane decides that step afresh, as after any host restart.

A smol cloud or boat host reads its account's plan before it serves anything. While its provider doesn't answer, it serves nothing and logs nothing: it sends the read six times, each bounded at 30 seconds, and exits 1 after about 3 minutes, saying it couldn't read the account's plan, or boat's limits; one the provider refuses outright exits at once. `Restart=on-failure` starts it again 5 s later, until the provider answers. Its machines run on at the provider meanwhile, and read `unknown` on the control plane, as a host that is down leaves them.

A host's log holds one info line for each step it ends, done, cancelled or failed with its error's first line, annotated with its `operation`, its `step` and its machine or checkpoint, as the operation's report carries a setup's output; an error for a step that died, with its cause; a warning for what a host went on past, such as a leftover it couldn't remove; and no line for a request it answered: the control plane reads and polls each host every few seconds. A request that answers `Internal`, or fails as no declared error does, logs an error with its cause; any other answer, `Unavailable` and a 404 for a path that names no action included, logs at debug; one cut short, by its caller or by the host's stop, logs nothing. `--log-level debug` on `ExecStart` logs every response too, with its method, path and status.

**The control plane** runs in the same kind of unit, as any user that owns its `stateDir`, with `ExecStart=/opt/clankerbox/<version>/bin/clankerbox-server --config /etc/clankerbox/server.json`. It runs no VMs and can share a box with a host, or run on a separate machine. Keep a backup of its `stateDir`: with the file gone, the VMs run on with nothing that knows them.

**Leftovers at a provider.** A smol cloud, boat or agent-sandbox host keeps a tombstone of each machine it deleted in `tombstones.json` under its `stateDir`, for a day from that delete and after it for as long as each sweep still finds the machine at the provider, and deletes whatever of that machine lands at the provider meanwhile, so three things leave resources at the provider, billed, that no sweep reaches: a wiped `stateDir`, a second control plane over the same hosts, and a restored backup older than what was made since. A tombstoned machine whose delete fails stays billed until a sweep deletes it: its host's log warns once, `sweep: couldn't delete machine <instance> (<handle>)`, each sweep after tries again, and the one that deletes it logs `sweep: deleted` at info. Find them by the host's mark. On smol cloud, it names each machine `cbx-<host id>-<instance>`. On boat, it labels each sandbox `cbx-host=<host id>` and `cbx-instance=<instance>`, and names each snapshot `cbx-<instance>`. On agent-sandbox, it labels each Sandbox, persistent volume claim, `VolumeSnapshot` and pod it makes `cbx-host=<host id>` and `cbx-instance=<instance>`, so `kubectl get sandboxes,pvc,volumesnapshots,pods -n <namespace> -l cbx-host=<host id> -L cbx-instance` lists them; a claim and a snapshot hold storage the cluster bills until they are deleted. One whose instance no row holds is a leftover. The rows' instances are in the store, which the control plane holds locked while it runs, so stop it first:

```sh
sqlite3 -readonly <stateDir>/server.db 'SELECT instance FROM machines UNION SELECT instance FROM checkpoints'
```

Start the control plane again, and delete each leftover in the provider's console or API, or on agent-sandbox with `kubectl delete` of its Sandbox, claims and snapshots, as a pod deleted alone is made again. Don't delete a marked resource the query lists.

**tart**, as the operator's user, in a LaunchAgent in its GUI session, with `KeepAlive` set to `{SuccessfulExit: false}` and `ExitTimeOut` to `60`; stop it with `launchctl bootout gui/<uid>/<label>`. A stop's SIGTERM ends the host once each `tart stop` it has begun has finished, a guest's shutdown taking about 6 s on a Mac, which the host bounds at 70 s. `ExitTimeOut` gives it that time, up to 60 s, the most launchd gives a LaunchAgent on macOS 27.2, which shows a larger value as 60: past it, or past launchd's default of 5 s, launchd kills the host mid-step, so the step's report is lost and the control plane decides it afresh once the host is back. A stop first ends the command of each `exec` in flight in its guest, as a cut does, all at once and beside the `tart` commands it waits for, within 20 s, or 50 s for a setup's with the removal of its script, inside `ExitTimeOut`. launchd's SIGTERM reaches the host alone, and once it exits, what is left of its process group, its `tart exec`s among them, measured on macOS 27.2 with a job of that shape. Each boot of a machine, as the host makes or starts it, ends with the host setting the guest's clock to its own with `sudo date`, and naming the public resolvers `1.1.1.1` and `9.9.9.9` on each of the guest's network services that names none, as Softnet blocks the gateway's resolver the guest gets by DHCP; a start of a machine that runs does both again, so a start retried after that step failed does them. A machine from the base boots about two weeks behind. A service whose resolvers a setup or a user set keeps them, and so does one where a tailnet join's `--accept-dns` names Tailscale's; a fork, a restore and a template's clones keep the guest's. The clock keeps macOS's own time server, `time.apple.com`. Pull each base with `tart pull` as that user before its first create. Apple allows two running macOS VMs on a Mac, whoever runs them, so a Tart host counts toward them each of its machines that runs and every other `tart run` process `ps` shows on the Mac, in any Tart home: one of the host's own `tart`, whatever its file is named, or of an executable named `tart`, run through a link of any name too. `capacity` and each boot count the operator's own VMs too, and a Linux VM a Tart runs as well. `ps` shows the arguments of every user's processes, root's and the system's among them on macOS 27.2. A run it can't tell from `ps` isn't counted: one of another Tart home through a copy of Tart's executable under another name, or through some paths that hold a space, as `ps` joins a process's arguments with spaces. Nor is a macOS VM another program runs, and a boot the Mac refuses for it fails `Capacity`. The host reads each machine as Tart does, from its VM's directory in the Tart home and the lock a `tart run` holds on the VM's `config.json`, which it reads with macOS's `/usr/bin/perl`, so a host refuses to start, naming it, where that Perl doesn't run, and from the VM's launchd job, never with `tart list`, so a read takes as long however many VMs, checkpoints and template copies the home holds. A machine runs while its job starts or runs it or any process holds that lock, so one you stop and then `tart run` yourself, under any name, say to see its screen, reads running: the control plane's next check, which finds a machine asked to be stopped running, shuts it down, as a stop does, and a capture or fork copies its disk as it runs.

**Network:** For [management access](#management-access) over HTTPS, allow the following connections. A local socket needs no network port.

| From | To | Port | For |
| --- | --- | --- | --- |
| Clients | The control plane | its `listen.port` | every command |
| The control plane | Each host | its `listen.port` | steps and reads |
| Clients that run `ssh` | Each host | its `machinePorts` | SSH straight to machines |

Clients never need a host's API port. The control plane and each host refuse any request that carries an `Origin` header, as every request a browser sends does, `Invalid` naming it: a web page whose name was rebound to their address, in a browser on any machine that reaches them, could otherwise act on every machine. A proxy in front of either must not add `Origin`. The control plane logs one line when a host stops answering, and one when it answers again. On a smolvm or Tart host, guests can reach the box's public addresses: a host API listening on one is in reach of its own guests, which its token then keeps out, and anything else listening there has only its own guard. Keep the host's API on a private address where the control plane can reach it, and publish machines' SSH on the public one with `publish.address`. On macOS with the application firewall on, allow incoming connections for each new `node` binary, which allows them for every program that `node` runs.

## SDK

`@gjermundgaraba/clankerbox-sdk` holds the API's schemas, errors and the client. Use `{ url, token }` for HTTPS, where `token` is a `Redacted` client credential. The Node transport also accepts `{ socket }` with an absolute path. SDK 1.2.3 talks to a control plane of release 1.2.x, which refuses other releases. It runs in Node, through `./node`, not in a browser page: the browser blocks its calls to another origin, as the control plane serves no CORS, and the control plane refuses the rest, which carry `Origin`. The SDK takes Effect and `@effect/platform-node` `~4.2.0` and `@gjermundgaraba/effect-actions` `>=0.40.0 <0.41.0` as peer dependencies: upgrade them together.

```ts
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Client, readSetup } from "@gjermundgaraba/clankerbox-sdk";
import * as NodeClient from "@gjermundgaraba/clankerbox-sdk/node";
import { Console, Effect } from "effect";

const program = Effect.gen(function* () {
  const client = yield* Client.Client;

  // Runs the setup once, on a machine it copies and then deletes.
  yield* client.buildTemplate({
    template: "dev",
    base: "ubuntu",
    size: "small",
    setup: { script: yield* readSetup("recipes/dev"), timeoutSeconds: 900 },
  });

  // Waits until it runs; the control plane chooses the host.
  const machine = yield* client.createMachine({ id: "dev", template: "dev" });

  yield* Console.log(machine.id, machine.ssh, machine.hostKey);
}).pipe(
  Effect.catchTag("Capacity", (error) =>
    Console.error(`no room: ${error.message}`)
  )
);

program.pipe(
  Effect.provide(NodeClient.layer({ socket: "/run/clankerbox/server.sock" })),
  Effect.provide(NodeServices.layer),
  Effect.runPromise
);
```

- Every action is a method named and typed as in the contract (`api.ts`), such as `client.forkMachine({ machine, name })` or `client.listHosts()`, its input optional where each of its fields is, and fails with tagged errors (`errors.ts`); `retryable(error)` says whether to try again.
- Over the wire, a control plane with no usable answer from a host answers 503 in one of two ways. effect-actions' built-in `Unavailable`, a `message` and `Retry-After: 1`, means nothing was recorded or sent, so trying again is safe. `Unconfirmed`, a `message` and no `Retry-After`, which only `execMachine` answers, means the command was sent to its host and may have run. The client reads both as `Unavailable`, `readOnly` true for the first and false for the second, so an SDK caller sees one error; a raw HTTP or MCP caller sees the two tags.
- A mutation answers once recorded, and the client waits until the resource rests: a machine with what was asked, its `phase` and `error` saying how it got there. `Client.make(url, { noWait: true })` skips the wait, and `timeout` bounds a mutation's reply and its wait together. One whose reply is lost fails `Unavailable`: it may have run, so read the resource.
- `machine.boots` counts the cold boots a machine ran in that the control plane knows of, so a program that kept the count it last read knows its memory and processes are gone when the count has risen. No runtime reports a reboot in place, or a stop and start it makes by itself between two reads, so an unchanged count doesn't prove the machine's memory and processes survived. `machine.unasked` is the last change no request asked for, with when a read found it: a machine its runtime `stopped` while it was asked to run, one that `started` while asked to stay stopped, which the control plane stops again, or one `lost`. A disk its runtime put back to older files, or a `/workspace` it emptied, as smol cloud may to a machine that loses its node, is none of these, and nothing detects it: a machine the loss left stopped where it ran records `stopped` alone, and one that comes back running records nothing at all. A stop is asked for, so it is never one. A machine its runtime stopped is never started again by the control plane: it rests `failed`, its `error` a `WrongState` saying nothing will start it, until a request starts it. Such a machine is intact, its disk kept, and not broken: answer `failed` with an `unasked` stop with `start`, never a delete and a create again, which loses its disk.
- `client.buildTemplate({ template, setup, base, size })` does what `clankerbox template build` does, and answers the `Build` once it ends; `client.listTemplates()`, `getTemplate` and `deleteTemplate` do the rest. `client.createMachine({ id, template: "web" })` clones a template's current build, or the one `web@N` names, at its sizes or the `size` given, and `machine.template` names the build.
- `client.stopMachine({ id, capture })` waits for the machine to stop and then for the checkpoint to be ready, failing with the capture's error when it failed.
- `client.execMachine({ id, argv, user, env, stdin, timeoutSeconds })` runs a command and answers `{ exitCode, output, truncated }`, with `mayStillRun` when a timeout's end couldn't be confirmed; `stdin` is a string. The client waits as long as the command runs, or `timeoutSeconds`, the host's 15 s for the end, the 10 s the control plane waits for a step under way on the machine, and the reply timeout. `client.listMachines()` and `client.listCheckpoints()` list everything, and take `{ labels }` to filter by labels.

## Release

A pushed tag publishes. Bump the version of every published package, commit, tag `v<version>`, and push the tag. `.github/workflows/npm.yml` checks that the tag names that version, then publishes each package whose version npm doesn't have yet, through npm trusted publishing. A new package's first version is published by hand with `vp pm publish`, then trusted with `npm trust github <package> --repo <repo> --file npm.yml --allow-publish`, which confirms at a terminal and signs in through the browser.

## License

MIT, see [LICENSE](LICENSE).
