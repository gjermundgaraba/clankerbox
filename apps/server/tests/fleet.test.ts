import { cpSync, rmSync } from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";
import type { BuildRequest } from "@gjermundgaraba/clankerbox-sdk";
import { Duration, Effect } from "effect";
import { expect } from "vite-plus/test";

import {
  callsTo,
  clientOf,
  eventually,
  firstHost,
  plane,
  request,
  running,
  runtimes,
} from "./support.ts";

const fixed = { id: "fixed", as: "fixed" as const };

const onFixed = (options: { recheck?: Duration.Duration } = {}) =>
  Effect.gen(function* () {
    const served = yield* running({
      hosts: [fixed],
      ...(options.recheck === undefined ? {} : { recheck: options.recheck }),
    });

    return {
      ...served,
      client: yield* clientOf(served.url),
      host: firstHost(served),
    };
  });

const onPlane = () =>
  Effect.gen(function* () {
    const planned = yield* plane({
      hosts: [fixed],
      recheck: Duration.millis(100),
    });

    return { ...planned, host: firstHost(planned) };
  });

const web: BuildRequest = {
  template: "web",
  base: "ubuntu",
  runtime: RuntimeName.make("fixed"),
  size: "small",
  setup: { script: "#!/bin/sh\n", timeoutSeconds: 30 },
};

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect("a build's copy outlives the delete of its builder", () =>
    Effect.gen(function* () {
      const served = yield* onFixed();
      const built = yield* served.client.buildTemplate(web);

      const builder = yield* eventually(
        Effect.sync(() => served.host.fake.removals),
        (removed) => removed.length > 0
      );

      const created = yield* served.client.createMachine({
        id: "dev",
        template: "web",
      });

      expect(built.phase).toBe("ready");
      expect(builder).toHaveLength(1);
      expect(created.phase).toBe("settled");
    })
  );

  it.effect(
    "a make that lands after its row rested undone is swept, and the machine that replaced the row is kept",
    () =>
      Effect.gen(function* () {
        const served = yield* onFixed({ recheck: Duration.millis(20) });

        const land = yield* served.host.fake.faults.landLate;

        const failed = yield* Effect.exit(
          served.client.createMachine(
            request("dev", { runtime: runtimes.fixed })
          )
        );

        const [undone] = yield* served.store.machines;

        const replaced = yield* served.client.createMachine(
          request("dev", { runtime: runtimes.fixed })
        );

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
        ).toStrictEqual([(yield* served.store.machines)[0]?.instance]);
      })
  );

  it.effect("a host sweep keeps a machine made after a deletion", () =>
    Effect.gen(function* () {
      const served = yield* onFixed();

      yield* served.client.createMachine(
        request("old", { runtime: runtimes.fixed })
      );
      yield* served.client.deleteMachine({ id: "old" });
      yield* served.client.createMachine(
        request("dev", { runtime: runtimes.fixed })
      );
      yield* eventually(
        Effect.sync(() => callsTo(served.host, "marked")),
        (lists) => lists.length >= 2
      );

      expect(callsTo(served.host, "delete")).toStrictEqual(["delete old"]);
      expect(served.host.fake.machines.has("dev")).toBe(true);
    })
  );

  it.effect(
    "a control plane over a wiped store deletes only what it deleted, and nothing of the first store's",
    () =>
      Effect.gen(function* () {
        const planned = yield* onPlane();
        const first = yield* planned.start();
        const client = yield* clientOf(first.url);

        yield* client.createMachine(
          request("dev", { runtime: runtimes.fixed })
        );
        yield* client.stopMachine({ id: "dev" });
        yield* client.buildTemplate(web);
        yield* eventually(first.store.machines, (rows) => rows.length === 1);
        planned.host.fake.calls.length = 0;
        yield* first.crash;

        rmSync(planned.stateDir, { recursive: true, force: true });

        const second = yield* planned.start();
        const other = yield* clientOf(second.url);

        yield* Effect.addFinalizer(() => second.crash);
        yield* other.createMachine(
          request("its-own", { runtime: runtimes.fixed })
        );
        yield* other.deleteMachine({ id: "its-own" });
        yield* Effect.sleep(Duration.seconds(1));

        expect(callsTo(planned.host, "deleteCopy")).toStrictEqual([]);
        expect(callsTo(planned.host, "delete")).toStrictEqual([
          "delete its-own",
        ]);
        expect(planned.host.fake.machines.has("dev")).toBe(true);
      })
  );

  it.effect(
    "a second control plane over the same host deletes nothing of the first one's",
    () =>
      Effect.gen(function* () {
        const planned = yield* onPlane();
        const aside = `${planned.dir}/first-store`;
        const first = yield* planned.start();

        yield* (yield* clientOf(first.url)).createMachine(
          request("dev", { runtime: runtimes.fixed })
        );
        yield* first.crash;

        cpSync(planned.stateDir, aside, { recursive: true });
        rmSync(planned.stateDir, { recursive: true, force: true });

        const other = yield* planned.start();
        const otherClient = yield* clientOf(other.url);

        yield* otherClient.createMachine(
          request("its-own", { runtime: runtimes.fixed })
        );
        yield* otherClient.deleteMachine({ id: "its-own" });
        yield* Effect.sleep(Duration.seconds(1));
        yield* other.crash;

        rmSync(planned.stateDir, { recursive: true, force: true });
        cpSync(aside, planned.stateDir, { recursive: true });

        const back = yield* planned.start();

        yield* Effect.addFinalizer(() => back.crash);
        yield* Effect.sleep(Duration.seconds(1));

        const [row] = yield* back.store.machines;

        expect(row?.name).toBe("dev");
        expect(callsTo(planned.host, "delete")).toStrictEqual([
          "delete its-own",
        ]);
        expect(planned.host.fake.machines.has("dev")).toBe(true);
      })
  );

  it.effect(
    "a control plane restored from a backup deletes only what it deleted, and no machine made after the backup",
    () =>
      Effect.gen(function* () {
        const planned = yield* onPlane();
        const backup = `${planned.dir}/backup`;
        const first = yield* planned.start();

        yield* (yield* clientOf(first.url)).createMachine(
          request("old", { runtime: runtimes.fixed })
        );
        yield* first.crash;

        cpSync(planned.stateDir, backup, { recursive: true });

        const second = yield* planned.start();

        yield* (yield* clientOf(second.url)).createMachine(
          request("new", { runtime: runtimes.fixed })
        );
        yield* second.crash;

        rmSync(planned.stateDir, { recursive: true, force: true });
        cpSync(backup, planned.stateDir, { recursive: true });

        const restored = yield* planned.start();
        const client = yield* clientOf(restored.url);

        yield* Effect.addFinalizer(() => restored.crash);
        yield* client.createMachine(
          request("gone", { runtime: runtimes.fixed })
        );
        yield* client.deleteMachine({ id: "gone" });
        yield* Effect.sleep(Duration.seconds(1));

        expect(callsTo(planned.host, "delete")).toStrictEqual(["delete gone"]);
        expect([...planned.host.fake.machines.keys()].toSorted()).toStrictEqual(
          ["new", "old"]
        );
      })
  );
});
