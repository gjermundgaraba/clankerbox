import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import { version } from "@gjermundgaraba/clankerbox-sdk";
import {
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Context, Duration, Effect, FileSystem, Layer, Redacted } from "effect";
import { Hex } from "effect/encoding";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import { connected } from "../../src/connection.ts";
import { newIdentity, prepareBase, rotate } from "../../src/guest.ts";
import * as Api from "../../src/platform/boat/api.ts";
import type { BoatType, Sandbox, SshKey } from "../../src/platform/boat/api.ts";
import * as Boat from "../../src/platform/boat/boat.ts";
import { Runtime } from "../../src/runtime.ts";
import type { Target } from "../../src/runtime.ts";
import { probe } from "../guest-session.ts";
import { initialSizes, grownSizes } from "../sizes.ts";
import { ended, endsACutCommand } from "./cut.ts";
import { liveHostId } from "./marks.ts";
import { liveMode } from "./mode.ts";
import {
  fileOf,
  ledgerOf,
  ledgersIn,
  liveLedgers,
  namedOver,
  over,
  retired,
  retiredOver,
  sweepRead,
  thisHost,
} from "./sweep.ts";
import type { Found } from "./sweep.ts";

const key = process.env["BOAT_API_KEY"];

const live = liveMode !== "off" && key !== undefined;

const evidence = process.env["CLANKERBOX_LIVE_EVIDENCE"];

const api = process.env["BOAT_API"] ?? "https://boat.dev/api/v1";

const environment = process.env["BOAT_ENVIRONMENT"];

const settings = (dir: string) => ({
  apiKeyFile: path.join(dir, "boat-key"),
  api,
  ...(environment === undefined ? {} : { environment }),
});

const nonce = () =>
  Hex.encode(globalThis.crypto.getRandomValues(new Uint8Array(6)));

const minted = (prefix: string) => `${prefix}-${nonce()}`;
const host = liveHostId(nonce());

const ledger = ledgerOf(liveLedgers, host);

const note = (kind: "sandbox" | "snapshot", id: string) => {
  if (kind === "sandbox") {
    ledger.source(id);
  } else {
    ledger.copy(id);
  }
};

const liveInstance = () =>
  Hex.encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));

const finding = (text: string) =>
  Effect.sync(() => {
    const line = `${new Date().toISOString()} ${text}\n`;

    if (evidence === undefined) {
      process.stdout.write(line);
    } else {
      appendFileSync(path.join(evidence, "boat-live.txt"), line);
    }
  });

const ofTheRun = (sandbox: Sandbox) => sandbox.labels?.["cbx-host"] === host;

const labels = (instance: string) => ({
  "cbx-host": host,
  "cbx-instance": instance,
});

const checkGuest = (sandbox: Sandbox) => {
  if (Api.restricted(sandbox) || !ofTheRun(sandbox)) {
    return Effect.die("Boat did not confirm sandbox isolation");
  }

  return Effect.void;
};

const services = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpClient.layerNodeHttp
);

const direct = Api.make(api, Redacted.make(key?.trim() ?? ""), environment);

const client = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* scratch;

  yield* fs.writeFileString(settings(dir).apiKeyFile, key ?? "", {
    mode: 0o600,
  });

  return { api: yield* direct, dir };
});

const leftovers = (boat: Api.Api, ledgers = ledger.ledgers) =>
  sweepRead(
    ledgers,
    Effect.map(
      Effect.all([boat.sandboxes({}), boat.savedSnapshots("cbx-")]),
      ([machines, copies]) => ({ machines, copies })
    ),
    {
      run: host,
      over: (each) => over(each, thisHost),
      named: namedOver,
    }
  );

const described = ({ machines, copies }: Found) =>
  [
    ...machines.map(
      ({ labels: marks }) =>
        `sandbox ${marks?.["cbx-host"] ?? ""}/${marks?.["cbx-instance"] ?? ""}`
    ),
    ...copies.map(({ name }) => `snapshot ${name}`),
  ].join(", ") || "nothing";

const emptied = (found: Found) =>
  found.machines.length === 0 && found.copies.length === 0;

const swept = (boat: Api.Api) =>
  Effect.gen(function* () {
    const before = yield* leftovers(boat);

    yield* finding(
      `the sweep selects ${described(before.swept)}; it lists, of other live runs, ${described(before.listed)}`
    );

    for (let pass = 0; pass < 5; pass += 1) {
      const now = yield* leftovers(boat);

      if (emptied(now.swept)) {
        break;
      }

      yield* Effect.forEach(
        now.swept.copies,
        ({ name }) => Effect.ignore(boat.unsave(name)),
        { discard: true }
      );
      yield* Effect.forEach(
        now.swept.machines,
        ({ id }) => Effect.ignore(boat.remove(id)),
        { discard: true }
      );

      for (let tries = 0; tries < 240; tries += 1) {
        if ((yield* leftovers(boat)).swept.machines.length === 0) {
          break;
        }

        yield* Effect.sleep(Duration.millis(500));
      }
    }

    const after = yield* leftovers(boat);

    yield* Effect.sync(() => {
      retiredOver(liveLedgers, after);
    });

    return after;
  });

const sshKeyOf = (dir: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const file = path.join(dir, "id_ed25519");

    yield* spawner.exitCode(
      ChildProcess.make("ssh-keygen", [
        "-q",
        "-t",
        "ed25519",
        "-N",
        "",
        "-C",
        "cbx-live",
        "-f",
        file,
      ])
    );

    return { file, publicKey: (yield* read(`${file}.pub`)).trim() };
  });

const family = (address: string | null | undefined) => {
  if (address === undefined || address === null) {
    return "none";
  }

  return address.includes(":") ? "IPv6" : "IPv4";
};

const sshAs = (
  dir: string,
  identity: string,
  answer: SshKey,
  command: string
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const knownHosts = path.join(dir, "known_hosts");
    const endpoint = Boat.endpointOf(answer);

    if (endpoint === undefined) {
      return yield* Effect.die(
        "boat answered an ssh endpoint with no host and port"
      );
    }

    const { host: address, port } = endpoint;

    yield* write(knownHosts, `live ${answer.hostKey}\n`);

    return yield* spawner.string(
      ChildProcess.make("ssh", [
        "-F",
        "/dev/null",
        "-i",
        identity,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "IdentityAgent=none",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${knownHosts}`,
        "-o",
        "HostKeyAlias=live",
        "-p",
        String(port),
        "-l",
        "user",
        address,
        command,
      ])
    );
  });

describe.runIf(live)("boat, against the real account", () => {
  if (liveMode === "inventory") {
    it.live(
      "lists sweep candidates without changing them",
      () =>
        Effect.gen(function* () {
          const { swept: candidates, listed } = yield* leftovers(
            yield* direct,
            () => ledgersIn(liveLedgers)
          );

          expect(existsSync(fileOf(liveLedgers, host))).toBe(false);
          process.stdout.write(
            `The next sweep would delete: ${described(candidates)}. Other live runs: ${described(listed)}.\n`
          );
        }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp)),
      { timeout: 5 * 60 * 1000 }
    );

    return;
  }

  it.live(
    "answers as the planning probe found, and settles what it left open",
    () =>
      Effect.gen(function* () {
        const { api: boat, dir } = yield* client;
        const identity = yield* sshKeyOf(dir);
        const made: string[] = [];
        const saved: string[] = [];

        yield* finding(`host ${host}: the run's mark on every sandbox`);
        yield* swept(boat);

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const left = yield* swept(boat);

            yield* finding(
              `left at the end: ${left.swept.machines.length} sandboxes and ${left.swept.copies.length} saved snapshots of this run or one over, of ${made.length} sandboxes and ${saved.length} snapshots this test made`
            );
          }).pipe(Effect.orDie)
        );

        const startsUsed = Effect.map(
          boat.limits,
          (limits) => limits.starts?.hour?.used ?? -1
        );

        const until = (id: string, state: "running" | "stopped") =>
          Effect.gen(function* () {
            for (let tries = 0; tries < 600; tries += 1) {
              const sandbox = yield* boat.sandbox(id);

              if (sandbox !== undefined) {
                yield* checkGuest(sandbox);

                if (Api.readyFor(sandbox, state)) {
                  return;
                }
              }

              yield* Effect.sleep(Duration.millis(500));
            }

            return yield* Effect.die(`${id} never reached ${state}`);
          });

        const limits = yield* boat.limits;

        const offered = (limits.machineTypes ?? []).flatMap(
          ({ type, available }) => (available ? [type] : [])
        );

        yield* finding(`GET /limits offers ${offered.join(", ")}`);
        expect(offered).toStrictEqual(
          expect.arrayContaining(["small", "default", "large"])
        );

        const a = minted("live");
        const before = yield* startsUsed;

        const first = yield* boat.create(
          { type: "small", labels: labels(a) },
          a
        );

        made.push(first.id);
        note("sandbox", first.id);

        yield* checkGuest(first);
        const listed = yield* boat.sandboxes(labels(a));
        yield* Effect.forEach(listed, checkGuest);
        yield* until(first.id, "running");

        const afterFirst = yield* startsUsed;

        const second = yield* boat.create(
          { type: "small", labels: labels(a) },
          a
        );

        yield* checkGuest(second);
        const afterSecond = yield* startsUsed;

        yield* finding(
          `a create spent ${afterFirst - before} start, and the same create sent again under its Idempotency-Key answered ${second.id === first.id ? "the same sandbox" : second.id} and spent ${afterSecond - afterFirst}; the label list right after the create showed ${listed.map(({ state }) => state).join(", ")}`
        );
        expect(second.id).toBe(first.id);
        expect(listed.map(({ id }) => id)).toStrictEqual([first.id]);
        expect(afterFirst - before).toBe(1);
        expect(afterSecond - afterFirst).toBe(0);

        const once = yield* boat.sshKey(first.id, identity.publicKey);
        const twice = yield* boat.sshKey(first.id, identity.publicKey);

        yield* finding(
          `/sshkey answered machineIp ${family(once.machineIp)} and sshEndpoint ${once.sshEndpoint === undefined || once.sshEndpoint === null ? "none" : "set"}, and the same key and address when sent the key again`
        );
        expect(twice.hostKey).toBe(once.hostKey);
        expect(Boat.endpointOf(twice)).toStrictEqual(Boat.endpointOf(once));

        const ssh = (id: string, answer: SshKey, command: string) =>
          Effect.andThen(
            until(id, "running"),
            sshAs(dir, identity.file, answer, command)
          );

        const lines = (yield* ssh(
          first.id,
          once,
          `grep -cxF -e '${identity.publicKey}' "$HOME/.ssh/authorized_keys"`
        )).trim();

        yield* finding(
          `a key sent to /sshkey twice is in authorized_keys ${lines} time(s)`
        );

        const disk = (answer: SshKey) =>
          Effect.map(
            ssh(
              first.id,
              answer,
              `lsblk -bdno SIZE "/dev/$(lsblk -no PKNAME "$(findmnt -no SOURCE /)" | head -n 1)" 2>/dev/null || lsblk -bdno SIZE "$(findmnt -no SOURCE /)"`
            ),
            (output) => Number(output.trim()) / 1024 ** 3
          );

        yield* finding(
          `small: the root's block device holds ${(yield* disk(once)).toFixed(2)} GiB`
        );

        const stopped = (id: string) =>
          Effect.andThen(boat.stop(id), until(id, "stopped"));

        const resumed = (id: string, type?: BoatType) =>
          Effect.gen(function* () {
            const starts = yield* startsUsed;

            const answer = yield* boat.resume(id, type);

            if (answer.restricted) {
              return yield* Effect.die(
                "Boat did not confirm sandbox isolation"
              );
            }

            yield* until(id, "running");

            return {
              answer: answer.kind,
              spent: (yield* startsUsed) - starts,
              key: yield* boat.sshKey(id, identity.publicKey),
            };
          });

        yield* stopped(first.id);

        const warm = yield* resumed(first.id);

        yield* finding(
          `a resume right after a stop answered ${warm.answer}, spent ${warm.spent} start, ${warm.key.hostKey === once.hostKey ? "the same" : "a new"} host key`
        );

        if (warm.answer === "kept") {
          expect(warm.spent).toBe(0);
          expect(warm.key.hostKey).toBe(once.hostKey);
        }

        for (const type of ["default", "large", "small"] as const) {
          yield* stopped(first.id);

          const resized = yield* resumed(first.id, type);

          yield* finding(
            `a resume onto ${type} answered ${resized.answer}, spent ${resized.spent} start, ${resized.key.hostKey === once.hostKey ? "the same" : "a new"} host key; the root's block device holds ${(yield* disk(resized.key)).toFixed(2)} GiB`
          );
          expect(resized.answer).toBe("started");
          expect(resized.spent).toBe(1);
        }

        yield* stopped(first.id);

        const snapshot = `cbx-${host}-snap`;

        saved.push(snapshot);
        note("snapshot", snapshot);
        yield* boat.save(first.id, snapshot);

        for (let tries = 0; tries < 1800; tries += 1) {
          const state = yield* boat.saved(snapshot);

          if (state?.status !== "saving") {
            yield* finding(
              `a save of a stopped sandbox ended ${state?.status}, from ${state?.sourceSandboxId === first.id ? "its" : "another"} sandbox`
            );
            expect(state?.status).toBe("ready");
            expect(state?.sourceSandboxId).toBe(first.id);
            break;
          }

          yield* Effect.sleep(Duration.millis(500));
        }

        const b = minted("live");

        const consumer = yield* boat.create(
          { type: "small", labels: labels(b), from: snapshot },
          b
        );

        made.push(consumer.id);
        note("sandbox", consumer.id);
        yield* checkGuest(consumer);
        yield* until(consumer.id, "running");
        yield* boat.unsave(snapshot);

        const gone = yield* boat.saved(snapshot);

        yield* finding(
          `a machine from the snapshot ran; once deleted, the snapshot reads ${gone === undefined ? "404" : gone.status}`
        );
        expect(gone).toBeUndefined();

        const edit = (answer: SshKey, word: "old" | "new") =>
          ssh(
            consumer.id,
            answer,
            `echo ${word} > "$HOME/${b}" && touch -d @1700000000 "$HOME/${b}" && stat -c '%s:%Y' "$HOME/${b}"`
          );

        const original = yield* edit(
          yield* boat.sshKey(consumer.id, identity.publicKey),
          "old"
        );

        expect(original.trim()).toBe("4:1700000000");
        yield* stopped(consumer.id);

        yield* boat.remove(first.id);
        yield* boat.remove(first.id);

        const deleted = yield* boat.sandbox(first.id);

        yield* finding(
          `a sandbox deleted twice then reads ${deleted === undefined ? "404" : deleted.state}`
        );
        expect(deleted).toBeUndefined();

        const newKey = (yield* resumed(consumer.id)).key;

        expect(yield* edit(newKey, "new")).toBe(original);
        yield* stopped(consumer.id);

        yield* Effect.sleep(Duration.minutes(11));

        const cold = yield* resumed(consumer.id);

        expect(cold.answer).toBe("started");
        expect(
          (yield* ssh(consumer.id, cold.key, `cat "$HOME/${b}"`)).trim()
        ).toBe("new");

        yield* finding(
          `a plain resume 11 minutes after a stop answered ${cold.answer}, spent ${cold.spent} start, ${cold.key.hostKey === newKey.hostKey ? "the same" : "a new"} host key and ${Boat.endpointOf(cold.key)?.host === Boat.endpointOf(newKey)?.host ? "the same" : "a new"} address`
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 40 * 60 * 1000 }
  );

  it.live(
    "starts a machine from the published disk after deleting its stopped builder",
    () =>
      Effect.gen(function* () {
        const { api: boat, dir } = yield* client;
        const identity = yield* sshKeyOf(dir);

        yield* finding(`host ${host}: the runtime run's mark`);
        yield* swept(boat);

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const listed = yield* boat.sandboxes({ "cbx-host": host });
            const left = yield* swept(boat);

            yield* finding(
              `left at the end: ${left.swept.machines.length} sandboxes and ${left.swept.copies.length} saved snapshots of this run or one over; the run had ${listed.filter(ofTheRun).length} sandboxes labelled cbx-host=${host} when it ended`
            );
          }).pipe(Effect.orDie)
        );

        const connect = Layer.build(
          Boat.layer(settings(dir), {
            id: host,
            stateDir: path.join(dir, "state"),
          })
        ).pipe(Effect.map(Context.get(Runtime)));

        const verifiedKey = Effect.fnUntraced(function* (
          guest: Parameters<typeof probe>[0],
          machine: Target
        ) {
          const { status, stdout } = yield* probe(guest, {
            machine,
            argv: [
              "cut",
              "-d",
              " ",
              "-f1,2",
              "/etc/ssh/ssh_host_ed25519_key.pub",
            ],
          });

          expect(status).toStrictEqual({ _tag: "Exited", code: 0 });

          const { hostKey } = yield* boat.sshKey(
            machine.handle,
            identity.publicKey
          );

          expect(stdout.trim()).toBe(hostKey.split(" ").slice(0, 2).join(" "));

          return stdout.trim();
        });

        const initial = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* connect;
            const guest = yield* connected(runtime);

            expect(runtime.checkSize(initialSizes)).toBeUndefined();

            const source = {
              name: "ci",
              instance: liveInstance(),
              ...initialSizes,
            };

            const made = yield* runtime.make(source, {
              _tag: "image",
              image: process.env["BOAT_BASE"] ?? "",
            });

            const ci: Target = { ...source, handle: made.handle };

            note("sandbox", made.handle);

            yield* guest.provision(ci);
            yield* prepareBase(guest, ci);
            yield* rotate(guest, ci);

            const started = yield* verifiedKey(guest, ci);

            const platform = yield* probe(guest, {
              machine: ci,
              argv: ["uname", "-srm"],
            });

            expect(platform.status).toStrictEqual({ _tag: "Exited", code: 0 });
            expect(platform.stdout.trim()).toMatch(
              /^Linux [^ ]+ (?:x86_64|aarch64)$/u
            );
            yield* finding(
              `Boat ${runtime.version}, ${platform.stdout.trim()}: verified guest ${version} on ${ci.name} (${ci.instance}); the guest's host key matches /sshkey`
            );

            return { ci, started };
          })
        );

        const runtime = yield* connect;
        const guest = yield* connected(runtime);

        const { ci, started } = initial;

        const reconnected = yield* probe(guest, {
          machine: ci,
          argv: ["whoami"],
          user: "admin",
        });

        expect(reconnected).toMatchObject({
          status: { _tag: "Exited", code: 0 },
          stdout: "admin\n",
        });
        yield* finding(
          "a fresh host connection verified the same guest and ran whoami as admin"
        );

        yield* runtime.stop(ci);
        yield* runtime.start(ci);

        const warm = yield* verifiedKey(guest, ci);

        yield* finding(
          `the guest verified after stop and start; kept the host key: ${warm === started}`
        );

        yield* runtime.stop(ci);

        yield* runtime.resize({ ...ci, ...initialSizes }, grownSizes);

        const resized = yield* runtime.sizes(ci);

        expect(resized.restriction).toBeUndefined();
        yield* runtime.start(ci);

        const cold = yield* verifiedKey(guest, ci);

        yield* finding(
          `a stopped resize to default reads ${resized.cpu} vCPUs and ${resized.memoryMiB} MiB; the start after it gave ${cold === started ? "the same" : "a new"} host key matching /sshkey`
        );

        yield* runtime.stop(ci);

        const snapInstance = liveInstance();

        note("snapshot", `cbx-${snapInstance}`);

        const build = { name: "build", instance: snapInstance };
        const snapshot = yield* runtime.publish(ci, build);
        yield* finding(`the stopped builder published ${snapshot}`);

        yield* runtime.delete(ci);
        yield* runtime.delete(ci);

        const twin = {
          name: "twin",
          instance: liveInstance(),
          ...grownSizes,
        };

        const created = yield* runtime.make(twin, {
          _tag: "copy",
          copy: { ...build, handle: snapshot, ...grownSizes },
        });

        const copy: Target = { ...twin, handle: created.handle };

        note("sandbox", created.handle);

        const marker = `/tmp/cbx-refused-${nonce()}`;

        const refused = yield* Effect.flip(
          probe(guest, { machine: copy, argv: ["touch", marker] })
        );

        expect(refused).toMatchObject({
          _tag: "GuestUnavailable",
          reason: "identity",
        });

        yield* guest.provision(copy);
        yield* rotate(guest, copy);
        yield* newIdentity(guest, copy);

        yield* guest.verify(copy);
        const copyKey = yield* verifiedKey(guest, copy);

        const absent = yield* probe(guest, {
          machine: copy,
          argv: ["test", "!", "-e", marker],
        });

        expect(absent.status).toStrictEqual({ _tag: "Exited", code: 0 });
        yield* finding(
          `the inherited builder identity was refused without running touch; verified guest ${version} on ${copy.name} (${copy.instance}) after enrollment`
        );

        yield* finding(
          `the new machine's key matches /sshkey and is ${copyKey === cold ? "the same as" : "unlike"} its source's`
        );
        expect(copyKey).not.toBe(cold);
        yield* runtime.delete(copy);

        const gone = yield* runtime.find(ci);
        yield* runtime.deleteCopy({ ...build, handle: snapshot });
        const snapshotGone = yield* boat.saved(snapshot);

        yield* finding(
          `after two deletes the machine is ${gone === undefined ? "gone" : "still found"}, and after exact deletion its snapshot is ${snapshotGone === undefined ? "gone" : "still found"}`
        );
        expect(gone).toBeUndefined();

        expect(snapshotGone).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 30 * 60 * 1000 }
  );

  it.live(
    "ends in the guest a command its exec's timeout cut, and not one beside it",
    () =>
      Effect.gen(function* () {
        const { api: boat, dir } = yield* client;

        yield* finding(`host ${host}: the cut run's mark`);
        yield* swept(boat);

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const left = yield* swept(boat);

            yield* finding(
              `left at the end: ${left.swept.machines.length} sandboxes and ${left.swept.copies.length} saved snapshots of this run or one over`
            );
          }).pipe(Effect.orDie)
        );

        const context = yield* Layer.build(
          Boat.layer(settings(dir), {
            id: host,
            stateDir: path.join(dir, "state"),
          })
        );

        const runtime = Context.get(context, Runtime);

        const source = {
          name: "cut",
          instance: liveInstance(),
          ...initialSizes,
        };

        const made = yield* runtime.make(source, {
          _tag: "image",
          image: process.env["BOAT_BASE"] ?? "",
        });

        note("sandbox", made.handle);

        const machine: Target = { ...source, handle: made.handle };

        yield* Effect.addFinalizer(() =>
          Effect.ignore(runtime.delete(machine))
        );

        const guest = yield* connected(runtime);
        yield* guest.provision(machine);
        expect(yield* endsACutCommand(guest, machine, finding)).toStrictEqual(
          ended
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 10 * 60 * 1000 }
  );

  it.live(
    "leaves nothing of its run behind, and lists what other live runs hold",
    () =>
      Effect.gen(function* () {
        const { api: boat } = yield* client;
        const left = yield* swept(boat);

        yield* finding(
          `the final listing: of this run and any over, ${described(left.swept)}; of other live runs, ${described(left.listed)}`
        );
        expect(left.swept).toStrictEqual({ machines: [], copies: [] });
        yield* Effect.sync(() => {
          retired(liveLedgers, host);
        });
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 5 * 60 * 1000 }
  );
});
