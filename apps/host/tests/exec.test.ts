import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import {
  chmod,
  mkdir,
  read,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Duration, Effect, Stream } from "effect";
import { assert, describe, expect } from "vite-plus/test";

import { markName, runInGuest, runPrivate } from "../src/exec.ts";
import type { GuestRuntime } from "../src/exec.ts";
import { newIdentity } from "../src/guest.ts";
import {
  endScript,
  guestShells,
  procfs,
  serialStormCases,
  shellsRequired,
  statOf,
  unsharedMark,
} from "./exec-cases.ts";
import { madeOn } from "./support.ts";

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a stop hook that clears its environment gets TERM before the host reports a lost reply",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine } = yield* madeOn("tart");
        const root = fake.root(machine.name);

        assert.isDefined(root);

        const dropped = new Internal({ message: "connection dropped" });

        const dropping: GuestRuntime = {
          exec: (target, command) =>
            "end" in command
              ? guest.exec(target, command)
              : guest.exec(target, command).pipe(
                  Effect.flatMap(({ output }) => Stream.runHead(output)),
                  Effect.andThen(Effect.fail(dropped))
                ),
        };

        const hook = path.join(root, "etc/clankerbox/stop");

        yield* newIdentity(guest, machine);
        yield* mkdir(path.dirname(hook));
        yield* write(
          hook,
          `#!/bin/sh
cd "$CLANKERBOX_ROOT"
exec env -i /bin/sh -c 'trap ": >termed; exit 0" TERM; echo ready; sleep 30 & wait'
`
        );
        yield* chmod(hook, 0o755);

        const failed = yield* Effect.flip(
          runPrivate(dropping, machine, "beforeStop", { argv: [hook] }, 30)
        );

        expect(failed).toMatchObject({ reason: { _tag: "unconfirmed" } });
        expect(JSON.stringify(failed)).not.toContain(dropped.message);
        expect(existsSync(path.join(root, "termed"))).toBe(true);
      }),
    30_000
  );

  describe.runIf(procfs)("with /proc", () => {
    it.effect("a completed preparation leaves its daemon running", () =>
      Effect.gen(function* () {
        const { guest, machine, fake } = yield* madeOn("tart");

        yield* runInGuest(
          guest,
          machine,
          {
            argv: [
              "/bin/sh",
              "-c",
              'sleep 30 </dev/null >/dev/null 2>&1 & echo $! >"$CLANKERBOX_ROOT/daemon"',
            ],
          },
          Duration.seconds(10)
        );

        const pid = Number(
          yield* read(path.join(fake.root(machine.name) ?? "", "daemon"))
        );

        expect(statOf(pid)?.state ?? "gone").not.toMatch(/^(?:gone|Z)$/u);
        process.kill(pid, "SIGKILL");
      })
    );
  });
});

const membersProgram =
  /^program='(?<awk>[^']+)'$/mu.exec(endScript)?.groups?.["awk"] ?? "";

const guestAwks = [
  ["awk"],
  ["mawk"],
  ["gawk"],
  ["original-awk"],
  ["busybox", "awk"],
].filter(
  ([file = "", ...rest]) =>
    spawnSync(file, [...rest, "BEGIN { exit 0 }"]).status === 0
);

interface Listed {
  readonly pid: number;
  readonly ppid: number;
  readonly state: "R" | "S" | "T";
  readonly root: boolean;
}

const ascending = (a: number, b: number) => a - b;

const seeded = (seed: number) => {
  let state = seed;

  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;

    return state % below;
  };
};

const commandOfWrappedPids = (seed: number): readonly Listed[] => {
  const pick = seeded(seed);
  const pids = new Set<number>();

  while (pids.size < 40) {
    pids.add(2 + pick(32_000));
  }

  const inOrder = [...pids];

  const tree = inOrder.map((pid, at): Listed => {
    const root = at === 0 || pick(8) === 0;

    return {
      pid,
      ppid: root ? 90_000 + at : (inOrder[pick(at)] ?? 0),
      state: (["R", "S", "T"] as const)[pick(3)] ?? "S",
      root,
    };
  });

  return tree
    .map((each) => ({ each, at: pick(1_000_000) }))
    .toSorted((a, b) => a.at - b.at)
    .map(({ each }) => each);
};

const self = 40_000;
const owner = 40_001;
const foreignChild = 40_002;
const reused = 40_003;
const protectedPids = [1, self, owner];

const listingOf = (word: string, tree: readonly Listed[]) =>
  [
    word,
    `${reused} 42 -T`,
    ".",
    ...protectedPids.map((pid) => `/proc/${pid}/cmdline`),
    ...tree.flatMap(({ pid, root }) => (root ? [`/proc/${pid}/cmdline`] : [])),
    ".",
    ...[
      ...tree,
      ...[...protectedPids, foreignChild, reused].map((pid) => ({
        pid,
        ppid: 1,
        state: "S",
      })),
    ].map(
      ({ pid, ppid, state }) =>
        `/proc/${pid}/stat:${pid} (sh) ${state} ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 0`
    ),
    "",
  ].join("\n");

describe.each(guestAwks.map((argv) => ({ name: argv.join(" "), argv })))(
  "an end's listing, by $name",
  ({ argv }) => {
    layer(NodeServices.layer)((it) => {
      it("orders STOP and KILL parent-first, skipping init, itself, the supervisor, a foreign child and a reused PID", () => {
        const word = `${markName}=${unsharedMark()}`;

        for (const seed of Array.from({ length: 25 }, (_, i) => i + 1)) {
          const tree = commandOfWrappedPids(seed);
          const byPid = new Map(tree.map((each) => [each.pid, each]));

          const { stdout } = spawnSync(
            argv[0] ?? "",
            [
              ...argv.slice(1),
              "-v",
              "signal=S",
              "-v",
              `self=${self}`,
              "-v",
              `owner=${owner}`,
              "-v",
              `direct=${foreignChild}`,
              "-v",
              "proc=1",
              membersProgram,
            ],
            { input: listingOf(word, tree), encoding: "utf-8" }
          );

          const [count = "", toStop = "", toKill = ""] = stdout.split("\n");

          expect(count, `seed ${seed}`).toBe(String(tree.length));

          for (const line of [toStop, toKill]) {
            const order = line.trim().split(" ").map(Number);

            expect(order.toSorted(ascending), `seed ${seed}`).toStrictEqual(
              tree.map(({ pid }) => pid).toSorted(ascending)
            );

            for (const pid of order) {
              const parent = byPid.get(byPid.get(pid)?.ppid ?? 0);

              expect(
                parent === undefined ||
                  order.indexOf(parent.pid) < order.indexOf(pid),
                `seed ${seed}: ${pid} is listed before its parent`
              ).toBe(true);
            }
          }
        }
      });
    });
  }
);

describe.each(guestShells)("under $name", ({ name, argv, installed }) => {
  describe.skipIf(!installed && !shellsRequired)(
    "where it is installed, as CI requires",
    () => {
      layer(NodeServices.layer)((it) => {
        it.effect("is installed", () =>
          Effect.sync(() => {
            expect(installed, `${name} is missing: install it`).toBe(true);
          })
        );
      });

      serialStormCases(argv);
    }
  );
});
