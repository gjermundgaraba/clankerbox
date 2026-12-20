import { cpSync, rmSync, unlinkSync } from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Semaphore, Duration, Effect, Option } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { update } from "../src/composition/membership.ts";
import * as Hosts from "../src/hosts.ts";
import * as Machines from "../src/machines.ts";
import { open } from "../src/platform/sqlite.ts";
import { Store } from "../src/store.ts";
import { facts } from "./chart-rows.ts";
import {
  callsTo,
  clientOf,
  eventually,
  firstHost,
  request,
  running,
  seed,
} from "./support.ts";

const fixed = { id: "fixed", as: "fixed" as const };

const onFixed = (options: { recheck?: Duration.Duration } = {}) =>
  Effect.gen(function* () {
    const served = yield* running({
      hosts: [fixed],
      ...(options.recheck === undefined ? {} : { recheck: options.recheck }),
    });

    const client = yield* clientOf(served.url);
    yield* seed(client);
    firstHost(served).fake.calls.length = 0;

    return { ...served, client, host: firstHost(served) };
  });

const onPlane = () =>
  Effect.gen(function* () {
    const planned = yield* running({
      hosts: [fixed],
      recheck: Duration.millis(100),
    });

    return { ...planned, host: firstHost(planned) };
  });

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "hosts and capacity keep revoked hosts visible only while work still references them",
    () =>
      Effect.gen(function* () {
        const { url, stateDir } = yield* running({
          hosts: [{ id: "owner" }, { id: "unused" }],
        });

        const client = yield* clientOf(url);
        yield* seed(client);
        yield* update(stateDir, { id: "owner", action: "revoke" });
        yield* update(stateDir, { id: "unused", action: "revoke" });

        const hosts = yield* eventually(
          client.listHosts(),
          (rows) => rows.length === 1 && rows[0]?.state === "unreachable"
        );

        expect(hosts).toMatchObject([{ id: "owner", state: "unreachable" }]);
        expect(yield* client.getCapacity()).toMatchObject({
          usage: [],
          unreported: [{ host: "owner", state: "unreachable" }],
        });
      })
  );

  it.effect(
    "a make that lands after its row rested undone is swept, and the next machine is kept",
    () =>
      Effect.gen(function* () {
        const served = yield* onFixed({ recheck: Duration.millis(20) });

        const land = yield* served.host.fake.faults.landLate;

        const failed = yield* Effect.exit(served.client.createMachine(request));

        const [undone] = yield* served.store.machines;

        const { machine: replaced } =
          yield* served.client.createMachine(request);

        yield* land;

        yield* eventually(
          Effect.sync(() => callsTo(served.host, "delete")),
          (deletes) => deletes.includes(`delete ${undone?.instance}`)
        );

        expect(failed._tag).toBe("Failure");
        expect(replaced.phase).toBe("settled");
        expect(
          [...served.host.fake.machines.values()].map(
            ({ instance }) => instance
          )
        ).toStrictEqual([
          (yield* served.store.findMachine(replaced.id)).pipe(Option.getOrThrow)
            .instance,
        ]);
      })
  );

  it.effect("a host sweep keeps a machine made after a deletion", () =>
    Effect.gen(function* () {
      const served = yield* onFixed();

      const {
        machine: { id: old },
      } = yield* served.client.createMachine(request);

      yield* served.client.deleteMachine({ id: old });

      const {
        machine: { id: dev },
      } = yield* served.client.createMachine(request);

      yield* eventually(
        Effect.sync(() => callsTo(served.host, "marked")),
        (lists) => lists.length >= 2
      );

      expect(callsTo(served.host, "delete")).toStrictEqual([`delete ${old}`]);
      expect(served.host.fake.machines.has(dev)).toBe(true);
    })
  );

  it.effect(
    "a control plane over a wiped store deletes only what it deleted, and nothing of the first store's",
    () =>
      Effect.gen(function* () {
        const planned = yield* onPlane();
        const client = yield* clientOf(planned.url);
        yield* seed(client);

        const {
          machine: { id: dev },
        } = yield* client.createMachine(request);

        yield* client.stopMachine({ id: dev });

        yield* eventually(planned.store.machines, (rows) => rows.length === 1);
        planned.host.fake.calls.length = 0;
        yield* planned.crash;

        unlinkSync(`${planned.stateDir}/server.db`);
        unlinkSync(`${planned.stateDir}/server.db.key`);

        const second = yield* planned.start();
        const other = yield* clientOf(second.url);

        yield* Effect.addFinalizer(() => second.crash);
        yield* seed(other);
        planned.host.fake.calls.length = 0;

        const {
          machine: { id: own },
        } = yield* other.createMachine(request);

        yield* other.deleteMachine({ id: own });
        yield* Effect.sleep(Duration.seconds(1));

        expect(callsTo(planned.host, "deleteCopy")).toStrictEqual([]);
        expect(callsTo(planned.host, "delete")).toStrictEqual([
          `delete ${own}`,
        ]);
        expect(planned.host.fake.machines.has(dev)).toBe(true);
      })
  );

  it.effect(
    "a second control plane over the same host deletes nothing of the first one's",
    () =>
      Effect.gen(function* () {
        const planned = yield* onPlane();
        const aside = `${planned.dir}/first-store`;

        const original = yield* clientOf(planned.url);
        yield* seed(original);
        planned.host.fake.calls.length = 0;

        const {
          machine: { id: dev },
        } = yield* original.createMachine(request);

        yield* planned.crash;

        cpSync(planned.stateDir, aside, { recursive: true });
        unlinkSync(`${planned.stateDir}/server.db`);
        unlinkSync(`${planned.stateDir}/server.db.key`);

        const other = yield* planned.start();
        const otherClient = yield* clientOf(other.url);

        yield* seed(otherClient);
        planned.host.fake.calls.length = 0;

        const {
          machine: { id: own },
        } = yield* otherClient.createMachine(request);

        yield* otherClient.deleteMachine({ id: own });
        yield* Effect.sleep(Duration.seconds(1));
        yield* other.crash;

        rmSync(planned.stateDir, { recursive: true, force: true });
        cpSync(aside, planned.stateDir, { recursive: true });

        const back = yield* planned.start();

        yield* Effect.addFinalizer(() => back.crash);
        yield* Effect.sleep(Duration.seconds(1));

        const [row] = yield* back.store.machines;

        expect(row?.name).toBe(dev);
        expect(callsTo(planned.host, "delete")).toStrictEqual([
          `delete ${own}`,
        ]);
        expect(planned.host.fake.machines.has(dev)).toBe(true);
      })
  );

  it.effect(
    "a control plane restored from a backup deletes only what it deleted, and no machine made after the backup",
    () =>
      Effect.gen(function* () {
        const planned = yield* onPlane();
        const backup = `${planned.dir}/backup`;

        const original = yield* clientOf(planned.url);
        yield* seed(original);
        planned.host.fake.calls.length = 0;

        const {
          machine: { id: old },
        } = yield* original.createMachine(request);

        yield* planned.crash;

        cpSync(planned.stateDir, backup, { recursive: true });

        const second = yield* planned.start();

        const {
          machine: { id: newer },
        } = yield* (yield* clientOf(second.url)).createMachine(request);

        yield* second.crash;

        rmSync(planned.stateDir, { recursive: true, force: true });
        cpSync(backup, planned.stateDir, { recursive: true });

        const restored = yield* planned.start();
        const client = yield* clientOf(restored.url);

        yield* Effect.addFinalizer(() => restored.crash);

        const {
          machine: { id: gone },
        } = yield* client.createMachine(request);

        yield* client.deleteMachine({ id: gone });
        yield* Effect.sleep(Duration.seconds(1));

        expect(callsTo(planned.host, "delete")).toStrictEqual([
          `delete ${gone}`,
        ]);
        expect([...planned.host.fake.machines.keys()].toSorted()).toStrictEqual(
          [newer, old].toSorted()
        );
      })
  );
});

layer(NodeServices.layer)((it) => {
  it.effect(
    "an offline fleet shares a single host probe per sweep and bounds the burst when resting machines check on their own",
    () =>
      Effect.gen(function* () {
        const store = yield* open({ stateDir: yield* scratch });

        for (let i = 0; i < 24; i += 1) {
          yield* store.insertMachine({
            ...facts({
              name: `m${i}`,
              instance: i.toString(16).padStart(32, "0"),
              host: "old",
            }),
            state: "made.settled",
          });
        }

        let probes = 0;

        const http = HttpClient.make(() =>
          Effect.suspend(() => {
            probes += 1;

            return Effect.never;
          })
        );

        const permits = {
          wait: yield* Semaphore.make(1),
          change: yield* Semaphore.make(1),
        };

        const hosts = Hosts.make(
          Effect.succeed({
            members: [{ id: "old", draining: false, eligible: () => true }],
            revoked: [],
          }),
          () => ({ ...permits, client: http, valid: () => true })
        );

        yield* Machines.make({
          recheck: Duration.seconds(30),
          failedRowsLast: Duration.hours(1),
        }).pipe(
          Effect.provideService(Hosts.Hosts, hosts),
          Effect.provideService(Store, store),
          Effect.forkScoped
        );
        yield* TestClock.adjust("89 seconds");
        expect(probes).toBe(3);
        yield* TestClock.adjust("23 seconds");
        expect(probes).toBe(11);
      })
  );
});
