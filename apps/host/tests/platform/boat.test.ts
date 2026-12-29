import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import { WrongState } from "@gjermundgaraba/clankerbox-sdk";
import { scratch } from "@gjermundgaraba/clankerbox-sdk/testing/files";
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Schedule,
  Scope,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";

import { connected } from "../../src/connection.ts";
import { runPrivate } from "../../src/exec.ts";
import { prepareBase, rotate, runBuild } from "../../src/guest.ts";
import * as BoatApi from "../../src/platform/boat/api.ts";
import {
  BoatSettings,
  endpointOf,
  make,
} from "../../src/platform/boat/boat.ts";
import { SweepEvery } from "../../src/platform/boat/tombstones.ts";
import {
  Handle,
  inTime,
  Runtime,
  stateIn,
  stateReadWait,
} from "../../src/runtime.ts";
import type { Interface, RuntimeError, Target } from "../../src/runtime.ts";
import { fakeBoat, image } from "../fake-boat.ts";
import type { FakeBoat, FakeBoatOptions } from "../fake-boat.ts";
import { cutAndLeftRunning } from "../guest-processes.ts";
import { probe } from "../guest-session.ts";
import { finished, runner } from "../operations-kit.ts";
import { runtimeContract } from "../runtime-contract.ts";
import { initialSizes, grownSizes, largerSizes } from "../sizes.ts";
import { stallingHttp } from "../stalling-http.ts";
import { enrolled } from "../support.ts";

const services = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpClient.layerNodeHttp
);

const onFakeBoatOver = (
  options: Omit<FakeBoatOptions, "dir">,
  http: Layer.Layer<HttpClient.HttpClient>
) =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const boat = yield* fakeBoat({ ...options, dir });

    const scope = yield* Scope.fork(yield* Effect.scope);

    const context = yield* Layer.buildWithScope(
      Layer.provide(
        boat.layer,
        Layer.mergeAll(
          NodeServices.layer,
          http,
          Layer.succeed(SweepEvery, Duration.millis(100))
        )
      ),
      scope
    );

    return {
      boat,
      dir,
      stop: Scope.close(scope, Exit.void),
      runtime: Context.get(context, Runtime),
    };
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

const onFakeBoatWith = (options: Omit<FakeBoatOptions, "dir">) =>
  onFakeBoatOver(options, NodeHttpClient.layerNodeHttp);

runtimeContract({
  name: "boat",
  image,
  sizes: initialSizes,
  larger: largerSizes,
  fixture: Effect.suspend(() => {
    const http = stallingHttp(NodeHttpClient.layerNodeHttp);

    return Effect.map(onFakeBoatOver({}, http.layer), ({ boat, runtime }) => ({
      runtime,
      faults: { ...boat.faults, stall: http.stall },
      unmarked: boat.unmarked,
    }));
  }),
});

const instanceOf = (seed: string) =>
  createHash("sha256").update(seed).digest("hex").slice(0, 32);

const made = (runtime: Interface, name: string) =>
  Effect.gen(function* () {
    const machine = { name, instance: instanceOf(name), ...initialSizes };

    const { handle } = yield* runtime.make(machine, { _tag: "image", image });

    return { ...machine, handle };
  });

const rootOf = (boat: FakeBoat, handle: string) =>
  boat.sandboxes.get(handle)?.root ?? "";

const hostKeyOf = (boat: FakeBoat, handle: string) =>
  readFileSync(
    path.join(rootOf(boat, handle), "etc/ssh/ssh_host_ed25519_key.pub"),
    "utf8"
  )
    .split(" ")
    .slice(0, 2)
    .join(" ");

const startsSince = (boat: FakeBoat, from: number) =>
  boat.calls.slice(from).filter((line) => line.split(" ").includes("start"))
    .length;

const onBoat = <A, E>(
  body: (fake: {
    readonly boat: FakeBoat;
    readonly dir: string;
    readonly stop: Effect.Effect<void>;
    readonly runtime: Interface;
  }) => Effect.Effect<A, E, Scope.Scope>,
  options: Omit<FakeBoatOptions, "dir"> = {}
) => Effect.scoped(Effect.flatMap(onFakeBoatWith(options), body));

const keyOf = (instance: string) => `cbx-boat-${instance}`;

const posts = (boat: FakeBoat, route: string) =>
  boat.calls.filter((line) => line.startsWith(`POST ${route} `));

const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const bodies = (boat: FakeBoat, route: string) =>
  boat.requests.flatMap(({ method, path: at, body }) =>
    method === "POST" && at === route ? [parsed(body)] : []
  );

describe("the boat runtime over fake boat", () => {
  it.live(
    "keeps build and startup inputs off boat's API",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");
          const token = "cbx-build-5b1d07e3";
          const script = `#!/bin/sh\n: private-body\necho "$TOKEN" >"$HOME/build-ran"\n`;

          const guest = yield* enrolled(runtime, machine);

          yield* prepareBase(guest, machine);
          yield* rotate(guest, machine);
          yield* runBuild(
            guest,
            machine,
            "build",
            { script },
            { TOKEN: token }
          );

          expect(
            readFileSync(
              path.join(rootOf(boat, machine.handle), "home/admin/build-ran"),
              "utf8"
            )
          ).toBe(`${token}\n`);
          yield* runPrivate(
            guest,
            machine,
            "start",
            {
              argv: [
                "/bin/sh",
                "-ec",
                'test -S "$CLANKERMUX_SOCKET"; test "$TOKEN" = "$(cat build-ran)"',
                "private-start",
              ],
              env: { TOKEN: token },
            },
            10
          );
          const observed = JSON.stringify([boat.requests, boat.calls]);

          expect(observed).not.toContain(token);
          expect(observed).not.toContain("private-body");
          expect(observed).not.toContain("private-start");
        })
      ),
    30_000
  );

  it.live(
    "a make whose answer was lost finds its sandbox by its labels, sends the create once, and spends one start",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          yield* boat.faults.dropAnswer("make");

          const machine = yield* made(runtime, "dev");

          expect(
            boat.requests.flatMap(({ method, path: at, idempotencyKey }) =>
              method === "POST" && at === "/sandboxes" ? [idempotencyKey] : []
            )
          ).toStrictEqual([keyOf(machine.instance)]);
          expect([...boat.sandboxes.keys()]).toStrictEqual([machine.handle]);
          expect(startsSince(boat, 0)).toBe(1);
        })
      ),
    30_000
  );

  it.live(
    "a make whose request was lost sends it again under the same key, and spends one start",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          yield* boat.loseRequest("make");

          const machine = yield* made(runtime, "dev");

          expect(posts(boat, "/sandboxes")).toStrictEqual([
            "POST /sandboxes lost",
            "POST /sandboxes 202 start",
          ]);
          expect([...boat.sandboxes.keys()]).toStrictEqual([machine.handle]);
          expect(startsSince(boat, 0)).toBe(1);
        })
      ),
    30_000
  );

  it.live(
    "a make whose answer is lost before boat lists its sandbox waits for the listing, and sends the create once",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          yield* boat.faults.dropAnswer("make");
          yield* boat.listsLag(2);

          const machine = yield* made(runtime, "dev");

          expect(posts(boat, "/sandboxes")).toStrictEqual([
            "POST /sandboxes 202 start dropped",
          ]);
          expect([...boat.sandboxes.keys()]).toStrictEqual([machine.handle]);
          expect(boat.starts()).toBe(1);
        })
      ),
    30_000
  );

  it.live(
    "a make whose resend boat holds in progress waits for its sandbox to be listed, and sends no third",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          yield* boat.faults.dropAnswer("make");
          yield* boat.listsLag(14);

          const machine = yield* made(runtime, "dev");

          expect(posts(boat, "/sandboxes")).toStrictEqual([
            "POST /sandboxes 202 start dropped",
            "POST /sandboxes 409 start",
          ]);
          expect([...boat.sandboxes.keys()]).toStrictEqual([machine.handle]);
        })
      ),
    30_000
  );

  it.live(
    "two hosts that make one instance make a sandbox each, under keys of their own",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const other = Context.get(
            yield* Layer.build(
              Layer.provide(boat.layerOf("other-host"), services)
            ),
            Runtime
          );

          const ours = yield* made(runtime, "dev");
          const theirs = yield* made(other, "dev");

          expect(theirs.handle).not.toBe(ours.handle);
          expect(
            boat.requests.flatMap(({ method, path: at, idempotencyKey }) =>
              method === "POST" && at === "/sandboxes" ? [idempotencyKey] : []
            )
          ).toStrictEqual([
            keyOf(ours.instance),
            `cbx-other-host-${ours.instance}`,
          ]);
        })
      ),
    30_000
  );

  it.live(
    "a cached pin refuses a new guest command until isolation returns, then re-keys",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");
          const before = hostKeyOf(boat, machine.handle);
          const guest = yield* enrolled(runtime, machine);

          const box = yield* Effect.orDie(
            Effect.fromNullishOr(boat.sandboxes.get(machine.handle))
          );

          box.holdsCreatorLogins = true;
          expect(yield* Effect.flip(guest.verify(machine))).toMatchObject({
            _tag: "GuestUnavailable",
          });
          box.holdsCreatorLogins = false;
          yield* rotate(guest, machine);

          const after = hostKeyOf(boat, machine.handle);

          expect(after).not.toBe(before);

          const ran = yield* probe(guest, {
            machine,
            argv: [
              "/bin/sh",
              "-c",
              "echo 'Host key verification failed.' >&2; exit 255",
            ],
          });

          expect(ran).toMatchObject({
            status: { _tag: "Exited", code: 255 },
            stderr: "Host key verification failed.\n",
          });
        })
      ),
    30_000
  );

  it.live(
    "a cached pin cannot authorize a new command while boat throttles every API call",
    () => {
      let throttled = false;

      return onBoat(
        ({ runtime }) =>
          Effect.gen(function* () {
            const machine = yield* made(runtime, "dev");
            const guest = yield* enrolled(runtime, machine);

            throttled = true;

            expect(yield* Effect.flip(guest.verify(machine))).toMatchObject({
              _tag: "GuestUnavailable",
            });
          }),
        { throttled: () => throttled }
      );
    },
    30_000
  );

  it.live(
    "a stop then start inside the warm window spends no start, a stopped resize one, and a cold start a new host key",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");
          const guest = yield* enrolled(runtime, machine);
          const key = hostKeyOf(boat, machine.handle);
          const warm = boat.calls.length;

          yield* runtime.stop(machine);
          yield* runtime.start(machine);

          expect(startsSince(boat, warm)).toBe(0);
          expect(hostKeyOf(boat, machine.handle)).toBe(key);

          yield* runtime.stop(machine);

          const resized = boat.calls.length;

          yield* runtime.resize(machine, largerSizes);

          expect(startsSince(boat, resized)).toBe(1);
          expect(yield* runtime.sizes(machine)).toStrictEqual(largerSizes);
          expect(boat.sandboxes.get(machine.handle)?.running).toBe(false);

          yield* boat.keepStoppedFor(0);

          const cold = boat.calls.length;

          yield* runtime.start(machine);

          const sandbox = `/sandboxes/${machine.handle}`;

          expect(bodies(boat, "/sandboxes")).toMatchObject([
            {
              requireDiskRetention: true,
              noEnv: true,
              monitoring: false,
              ttlSeconds: null,
            },
          ]);

          for (const body of bodies(boat, `${sandbox}/stop`)) {
            expect(body).toStrictEqual({
              requireDiskRetention: true,
              exact: true,
            });
          }

          for (const body of bodies(boat, `${sandbox}/resume`)) {
            expect(body).toMatchObject({ ttlSeconds: null, noEnv: true });
            expect(body).not.toHaveProperty("monitoring");
          }

          expect(startsSince(boat, cold)).toBe(1);
          expect(hostKeyOf(boat, machine.handle)).not.toBe(key);

          const ran = yield* probe(guest, {
            machine,
            argv: ["/bin/sh", "-c", "echo cold"],
          });

          expect(ran).toMatchObject({
            status: { _tag: "Exited", code: 0 },
            stdout: "cold\n",
          });
        })
      ),
    30_000
  );

  it.live(
    "an exec its caller cuts short leaves its command running, as boat does, its writes to stdout dying of SIGPIPE, until a stop ends it",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");

          expect(
            yield* cutAndLeftRunning(
              runtime,
              machine,
              rootOf(boat, machine.handle),
              runtime.stop(machine)
            )
          ).toBe("141");
        })
      ),
    20_000
  );

  it.live(
    "when the save answer is lost, publish reads the snapshot by name instead of sending a second save",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");

          yield* runtime.stop(machine);
          yield* boat.dropAnswer("save");

          const copy = yield* runtime.publish(machine, {
            name: "snap",
            instance: instanceOf("snap"),
          });

          expect(boat.snapshots.get(copy)?.status).toBe("ready");
          expect(
            boat.calls.filter((line) =>
              line.startsWith("POST /saved-snapshots")
            )
          ).toStrictEqual(["POST /saved-snapshots 202 dropped"]);
        })
      ),
    30_000
  );

  it.live(
    "publish refuses a reserved name already in use and never deletes another save",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");
          const copy = { name: "snap", instance: instanceOf("snap") };
          const name = `cbx-${copy.instance}`;

          yield* runtime.stop(machine);
          yield* boat.saveAs(machine.handle, name, "2 seconds");

          const handle = name;
          const other = yield* made(runtime, "other");
          yield* runtime.stop(other);

          const host = yield* runner({ runtime: () => runtime }).pipe(
            Effect.provide(NodeServices.layer)
          );

          const refused = yield* finished(host, {
            _tag: "publish",
            machine: other,
            copy,
          });

          expect(refused.error?._tag).toBe("Internal");
          expect(boat.snapshots.get(handle)?.sourceSandboxId).toBe(
            machine.handle
          );
          expect(posts(boat, "/saved-snapshots")).toStrictEqual([]);
        })
      ),
    30_000
  );

  it.live(
    "only exact cleanup after restart removes a late save and preserves the disk a new machine boots with a key of its own",
    () =>
      onBoat(({ boat, runtime, stop }) =>
        Effect.gen(function* () {
          const source = yield* made(runtime, "dev");

          const guest = yield* enrolled(runtime, source);

          yield* probe(guest, {
            machine: source,
            argv: ["/bin/sh", "-c", 'echo kept >"$CLANKERBOX_ROOT/marker"'],
          });
          yield* runtime.stop(source);

          const refused = yield* Effect.flip(
            probe(guest, { machine: source, argv: ["true"] })
          );

          expect(refused).toMatchObject({
            _tag: "GuestUnavailable",
            reason: "transport",
          });

          const build = { name: "build", instance: instanceOf("build") };
          const handle = yield* runtime.publish(source, build);

          const key = hostKeyOf(boat, source.handle);

          const host = yield* runner({ runtime: () => runtime }).pipe(
            Effect.provide(NodeServices.layer)
          );

          yield* boat.landSaveDuringDelete;

          const late = yield* finished(host, {
            _tag: "publish",
            machine: source,
            copy: { name: "late", instance: instanceOf("late") },
          });

          expect(late.status).toBe("failed");

          const removed = yield* finished(host, {
            _tag: "remove",
            machine: source,
          });

          expect(removed.status).toBe("done");
          expect(boat.sandboxes.has(source.handle)).toBe(false);
          expect(boat.snapshots.size).toBe(2);
          expect(late.outcome.cleared).toBeUndefined();

          yield* stop;

          const restarted = Context.get(
            yield* Layer.build(Layer.provide(boat.layer, services)),
            Runtime
          );

          const lost = { name: "late", instance: instanceOf("late") };
          const target = { ...lost, handle: restarted.derivedCopyHandle(lost) };
          expect(
            yield* Effect.flip(restarted.deleteCopy(target))
          ).toMatchObject({ _tag: "Internal" });
          yield* restarted.deleteCopy({ ...target, unconfirmed: true });
          expect([...boat.snapshots.keys()]).toStrictEqual([handle]);

          const origin = {
            _tag: "copy",
            copy: { ...build, ...initialSizes, handle },
          } as const;

          const from = boat.calls.length;

          const machine = {
            name: source.name,
            instance: instanceOf("working"),
            ...grownSizes,
          };

          const copy = yield* restarted.make(machine, origin);

          expect(startsSince(boat, from)).toBe(1);
          expect(
            yield* restarted.sizes({ ...machine, handle: copy.handle })
          ).toStrictEqual(grownSizes);

          const inherited = yield* Effect.flip(
            probe(
              yield* connected(restarted).pipe(
                Effect.provide(NodeServices.layer)
              ),
              {
                machine: { ...machine, handle: copy.handle },
                argv: [
                  "/bin/sh",
                  "-c",
                  'echo overwritten >"$CLANKERBOX_ROOT/marker"',
                ],
              }
            )
          );

          expect(inherited).toMatchObject({
            _tag: "GuestUnavailable",
            reason: "identity",
          });
          expect(
            readFileSync(path.join(rootOf(boat, copy.handle), "marker"), "utf8")
          ).toBe("kept\n");
          expect(hostKeyOf(boat, copy.handle)).not.toBe(key);
        })
      ),
    30_000
  );

  it.live(
    "a cut publication leaves its save at its reserved destination, where deletion conflicts until the save ends",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const source = yield* made(runtime, "dev");
          yield* runtime.stop(source);
          yield* boat.savesLast("3 seconds");

          const publishing = yield* Effect.forkChild(
            runtime.publish(source, {
              name: "build",
              instance: instanceOf("build"),
            })
          );

          yield* Effect.sleep("1 second");

          const cutAt = Date.now();

          yield* Fiber.interrupt(publishing);

          expect(Date.now() - cutAt).toBeLessThan(1000);

          const lost = { name: "build", instance: instanceOf("build") };

          const left = {
            ...lost,
            handle: runtime.derivedCopyHandle(lost),
            unconfirmed: true as const,
          };

          const refused = yield* Effect.flip(runtime.deleteCopy(left));

          yield* runtime.deleteCopy(left).pipe(
            Effect.retry({
              schedule: Schedule.spaced("200 millis"),
              times: 50,
            })
          );

          expect(left.handle).toBe(`cbx-${instanceOf("build")}`);
          expect(refused._tag).toBe("Conflict");
          expect([...boat.snapshots.keys()]).toStrictEqual([]);
        })
      ),
    30_000
  );

  it.live(
    "a resize whose answer was lost finishes from what boat holds, and leaves the machine stopped at its new type",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");

          yield* runtime.stop(machine);
          yield* boat.dropAnswer("resume");
          yield* runtime.resize(machine, grownSizes);

          expect(boat.sandboxes.get(machine.handle)).toMatchObject({
            type: "default",
            running: false,
          });
          expect(yield* runtime.sizes(machine)).toStrictEqual(grownSizes);
        })
      ),
    30_000
  );

  it.live(
    "a retype that boots a restricted machine fails with the new size and stops it without a second resume",
    () => {
      let mask: ((line: string) => void) | undefined;

      return onBoat(
        ({ boat, runtime }) =>
          Effect.gen(function* () {
            const host = yield* runner({ runtime: () => runtime }).pipe(
              Effect.provide(NodeServices.layer)
            );

            const machine = yield* made(runtime, "dev");
            yield* runtime.stop(machine);

            const box = yield* Effect.orDie(
              Effect.fromNullishOr(boat.sandboxes.get(machine.handle))
            );

            mask = (line) => {
              if (line.includes("/resume")) {
                box.monitoring = true;
              }
            };

            const report = yield* finished(host, {
              _tag: "resize",
              machine,
              to: grownSizes,
            });

            expect(report).toMatchObject({
              status: "failed",
              error: { _tag: "Internal" },
              outcome: { sizes: grownSizes },
            });
            expect(box.running).toBe(false);
            expect(
              posts(boat, `/sandboxes/${machine.handle}/resume`)
            ).toHaveLength(1);
            expect(
              bodies(boat, `/sandboxes/${machine.handle}/stop`).at(-1)
            ).toStrictEqual({ requireDiskRetention: true, exact: true });
            expect(yield* runtime.find(machine)).toBe(machine.handle);
            expect(
              yield* Effect.flip(
                runtime.publish(machine, {
                  name: "snap",
                  instance: instanceOf("snap"),
                })
              )
            ).toMatchObject({ _tag: "Internal" });
            expect(boat.snapshots.size).toBe(0);
            yield* runtime.delete(machine);
            expect(yield* runtime.find(machine)).toBeUndefined();
          }),
        { onCall: (line) => mask?.(line) }
      );
    },
    30_000
  );

  it.live(
    "a resize whose request was lost sends it again at boat's next poll, not at once",
    () => {
      const resumes: Array<readonly [string, number]> = [];

      return onBoat(
        ({ boat, runtime }) =>
          Effect.gen(function* () {
            const machine = yield* made(runtime, "dev");

            yield* runtime.stop(machine);
            yield* boat.loseRequest("resume");
            yield* runtime.resize(machine, grownSizes);

            expect(resumes.map(([line]) => line)).toStrictEqual([
              `POST /sandboxes/${machine.handle}/resume lost`,
              `POST /sandboxes/${machine.handle}/resume 202 start`,
            ]);
            expect(
              (resumes[1]?.[1] ?? 0) - (resumes[0]?.[1] ?? 0)
            ).toBeGreaterThanOrEqual(450);
            expect(boat.sandboxes.get(machine.handle)?.type).toBe("default");
          }),
        {
          onCall: (line) => {
            if (line.includes("/resume")) {
              resumes.push([line, Date.now()]);
            }
          },
        }
      );
    },
    30_000
  );

  it.live(
    "a resize boat takes but resumes at the old type fails naming both, at one start",
    () => {
      let revert: (() => void) | undefined;

      return onBoat(
        ({ boat, runtime }) =>
          Effect.gen(function* () {
            const machine = yield* made(runtime, "dev");

            yield* runtime.stop(machine);
            revert = () => {
              const sandbox = boat.sandboxes.get(machine.handle);

              if (sandbox !== undefined) {
                sandbox.type = "small";
              }
            };

            const from = boat.starts();

            const failed = yield* Effect.flip(
              runtime.resize(machine, grownSizes)
            );

            expect(failed).toMatchObject({ _tag: "Internal" });
            expect(failed.message).toContain("to default");
            expect(failed.message).toContain("at small");
            expect(boat.starts() - from).toBe(1);
            expect(boat.sandboxes.get(machine.handle)).toMatchObject({
              type: "small",
              running: false,
            });
          }),
        {
          onCall: (line) => {
            if (line.includes("/resume")) {
              revert?.();
            }
          },
        }
      );
    },
    30_000
  );

  it.live(
    "a resize whose every request is lost fails after three, at no start",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");

          yield* runtime.stop(machine);
          yield* boat.loseRequest("resume", 10);

          const from = boat.starts();

          const failed = yield* Effect.flip(
            runtime.resize(machine, grownSizes)
          );

          expect(failed.message).toContain("none of 3 resizes");
          expect(
            boat.calls.filter((line) => line.includes("/resume"))
          ).toHaveLength(3);
          expect(boat.starts() - from).toBe(0);
        })
      ),
    30_000
  );

  it.live(
    "takes a gateway's 502 for a lost answer, and finishes the delete it cut",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");

          yield* boat.gatewayOnce("delete");
          yield* runtime.delete(machine);

          expect(boat.sandboxes.has(machine.handle)).toBe(false);
          expect(
            boat.calls.filter((line) => line.startsWith("DELETE /sandboxes/"))
          ).toStrictEqual([
            `DELETE /sandboxes/${machine.handle} 502 gateway`,
            `DELETE /sandboxes/${machine.handle} 202`,
          ]);
        })
      ),
    30_000
  );

  it.live(
    "fails a make at once when boat puts its sandbox in error",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          yield* boat.failNextSandbox;

          const failed = yield* Effect.flip(made(runtime, "dev"));

          expect(failed).toMatchObject({ _tag: "Internal" });
          expect(failed.message).toContain("in error");
        })
      ),
    30_000
  );

  it.live(
    "lists every page of the sandboxes this host marked",
    () =>
      onBoat(
        ({ runtime }) =>
          Effect.gen(function* () {
            const machines = yield* Effect.forEach(["a", "b", "c"], (name) =>
              made(runtime, name)
            );

            const observed = yield* runtime.observe(machines);

            expect(Object.fromEntries(observed)).toStrictEqual({
              a: "running",
              b: "running",
              c: "running",
            });
          }),
        { pageSize: 1 }
      ),
    30_000
  );

  it.live(
    "reads one machine by its ID, and lists the host's sandboxes only for several",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const a = yield* made(runtime, "a");
          const b = yield* made(runtime, "b");

          const asked = () =>
            boat.requests.map(({ method, path: at }) =>
              `${method} ${at}`.replace(/\?.*/u, "?")
            );

          const masked = yield* Effect.orDie(
            Effect.fromNullishOr(boat.sandboxes.get(a.handle))
          );

          masked.holdsCreatorLogins = "false";

          const before = boat.requests.length;
          const one = yield* runtime.observe([a]);
          const single = asked().slice(before);
          const middle = boat.requests.length;

          const fleet = yield* runtime.observe([a, b]);

          const several = asked().slice(middle);

          expect(Object.fromEntries(one)).toStrictEqual({ a: "restricted" });
          expect(Object.fromEntries(fleet)).toStrictEqual({
            a: "restricted",
            b: "running",
          });
          expect(single).toStrictEqual([`GET /sandboxes/${a.handle}`]);
          expect(several).toStrictEqual(["GET /sandboxes?"]);
        })
      ),
    30_000
  );
});

type Held =
  | "running"
  | "archiving"
  | "stopped"
  | "expired"
  | "error"
  | "cancelled"
  | "gone";

const holding = (
  boat: FakeBoat,
  runtime: Interface,
  machine: Target,
  held: Held
): Effect.Effect<void, RuntimeError> => {
  switch (held) {
    case "running": {
      return Effect.void;
    }

    case "archiving": {
      return boat.archiveSlowly(machine.handle, 4);
    }

    case "stopped": {
      return runtime.stop(machine);
    }

    case "expired": {
      return boat.expire(machine.handle);
    }

    case "error": {
      return boat.fail(machine.handle);
    }

    case "cancelled": {
      return boat.cancel(machine.handle);
    }

    case "gone": {
      return boat.vanish(machine.handle);
    }
  }
};

const outcome = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.match(effect.pipe(Effect.timeout("20 seconds")), {
    onFailure: (error) =>
      error instanceof WrongState ? `${error._tag} ${error.state}` : error._tag,
    onSuccess: () => "done",
  });

const everyHeld: readonly Held[] = [
  "running",
  "archiving",
  "stopped",
  "expired",
  "error",
  "cancelled",
  "gone",
];

const endedWithin = <A, E>(
  effect: Effect.Effect<A, E>,
  within: Duration.Input
) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect);

    yield* TestClock.adjust(within);

    return running.pollUnsafe();
  });

const failureOf = <A, E>(ended: Exit.Exit<A, E> | undefined) =>
  ended !== undefined && Exit.isFailure(ended)
    ? Cause.squash(ended.cause)
    : undefined;

describe("each boat goal from each state boat holds", () => {
  it.live(
    "ends where the state allows, reading the sandbox as its refusals do",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const found = yield* Effect.forEach(
            everyHeld,
            (held) =>
              Effect.gen(function* () {
                const holdingFor = (goal: string) =>
                  Effect.tap(made(runtime, `${held}-${goal}`), (machine) =>
                    holding(boat, runtime, machine, held)
                  );

                const read = yield* holdingFor("read");
                const start = yield* holdingFor("start");
                const stop = yield* holdingFor("stop");
                const remove = yield* holdingFor("delete");

                return [
                  held,
                  {
                    observe: stateIn(yield* runtime.observe([read]), read),
                    find:
                      (yield* runtime.find(read)) === read.handle
                        ? "found"
                        : "none",
                    publish: yield* outcome(
                      runtime.publish(read, {
                        name: "snap",
                        instance: instanceOf(`${held}-snap`),
                      })
                    ),
                    start: yield* outcome(runtime.start(start)),
                    stop: yield* outcome(runtime.stop(stop)),
                    delete: yield* outcome(runtime.delete(remove)),
                  },
                ] as const;
              }),
            { concurrency: "unbounded" }
          );

          expect(Object.fromEntries(found)).toStrictEqual({
            running: {
              observe: "running",
              find: "found",
              publish: "WrongState running",
              start: "done",
              stop: "done",
              delete: "done",
            },
            archiving: {
              observe: "unknown",
              find: "found",
              publish: "done",
              start: "done",
              stop: "done",
              delete: "done",
            },
            stopped: {
              observe: "stopped",
              find: "found",
              publish: "done",
              start: "done",
              stop: "done",
              delete: "done",
            },
            expired: {
              observe: "missing",
              find: "found",
              publish: "Missing",
              start: "Missing",
              stop: "done",
              delete: "done",
            },
            error: {
              observe: "stopped",
              find: "found",
              publish: "WrongState error",
              start: "done",
              stop: "done",
              delete: "done",
            },
            cancelled: {
              observe: "missing",
              find: "none",
              publish: "Missing",
              start: "Missing",
              stop: "done",
              delete: "done",
            },
            gone: {
              observe: "missing",
              find: "none",
              publish: "Missing",
              start: "Missing",
              stop: "done",
              delete: "done",
            },
          });
        })
      ),
    120_000
  );

  it.live(
    "a start whose sandbox goes once boat took its resume answers Missing",
    () => {
      let vanish: (() => void) | undefined;

      return onBoat(
        ({ boat, runtime }) =>
          Effect.gen(function* () {
            const machine = yield* made(runtime, "dev");

            yield* runtime.stop(machine);
            vanish = () => {
              boat.vanishNow(machine.handle);
            };

            expect(yield* Effect.flip(runtime.start(machine))).toMatchObject({
              _tag: "Missing",
              machine: "dev",
            });
          }),
        {
          keepsStoppedFor: "0 millis",
          onCall: (line) => {
            if (line.includes("/resume")) {
              vanish?.();
              vanish = undefined;
            }
          },
        }
      );
    },
    30_000
  );

  it.live(
    "a make, and a start onto a new machine, end only once boat has restored every file",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const answered = (handle: string) =>
            boat.sandboxes.get(handle)?.answeredHydrated;

          yield* boat.hydrateNext(6);

          const machine = yield* made(runtime, "dev");

          expect(answered(machine.handle)).toBe(true);

          yield* runtime.stop(machine);
          yield* boat.keepStoppedFor(0);
          yield* boat.hydrateNext(6);
          yield* runtime.start(machine);

          expect(answered(machine.handle)).toBe(true);
        })
      ),
    30_000
  );

  it.live(
    "after a timed-out start exec waits for every file",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          const machine = yield* made(runtime, "dev");
          const guest = yield* enrolled(runtime, machine);

          const sandbox = yield* Effect.orDie(
            Effect.fromNullishOr(boat.sandboxes.get(machine.handle))
          );

          yield* runtime.stop(machine);
          yield* boat.keepStoppedFor(0);
          yield* boat.hydrateNext(Infinity);

          yield* Effect.gen(function* () {
            const starting = yield* Effect.forkChild(runtime.start(machine));

            yield* TestClock.withLive(
              Effect.repeat(
                Effect.sync(() => sandbox.answeredHydrated),
                {
                  until: (done) => done === false,
                  schedule: Schedule.spaced("20 millis"),
                }
              )
            );
            yield* TestClock.adjust("10 minutes");

            expect(yield* Effect.flip(Fiber.join(starting))).toMatchObject({
              _tag: "Internal",
            });
          }).pipe(Effect.provide(TestClock.layer()));

          sandbox.hydratingFor = 2;
          const ran = yield* probe(guest, { machine, argv: ["true"] });

          expect(ran.status).toStrictEqual({ _tag: "Exited", code: 0 });
          expect(sandbox.answeredHydrated).toBe(true);
        })
      ),
    30_000
  );

  it.live(
    "a make whose sandbox boat cancels for want of a machine answers Capacity",
    () =>
      onBoat(({ boat, runtime }) =>
        Effect.gen(function* () {
          yield* boat.cancelNextSandbox;

          expect(yield* Effect.flip(made(runtime, "dev"))).toMatchObject({
            _tag: "Capacity",
          });
        })
      ),
    30_000
  );
});

const pagesAtMost = 20;

const paging = (cursors: ReadonlyArray<string | null>) => {
  let page = 0;

  return {
    pages: () => page,
    client: HttpClient.make((request) =>
      Effect.suspend(() => {
        const nextCursor = cursors[Math.min(page, cursors.length - 1)];

        page += 1;

        return page > pagesAtMost
          ? Effect.die(`the list asked for page ${page}`)
          : Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ sandboxes: [], pageInfo: { nextCursor } })
              )
            );
      })
    ),
  };
};

const listedBy = (client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const api = yield* BoatApi.make(
      "https://boat.test/api/v1",
      Redacted.make("fake")
    ).pipe(Effect.provideService(HttpClient.HttpClient, client));

    return yield* Effect.exit(api.sandboxes({ "cbx-host": "boat" }));
  });

describe("boat's sandbox list", () => {
  it.effect(
    "fails as unanswered on a cursor boat answered before, and asks no page again",
    () =>
      Effect.gen(function* () {
        for (const [cursors, asked] of [
          [["same"], 2],
          [["a", "b", "a"], 3],
        ] as const) {
          const { client, pages } = paging(cursors);
          const listed = yield* listedBy(client);

          expect(
            Exit.isFailure(listed) && Cause.squash(listed.cause)
          ).toMatchObject({ _tag: "Unanswered" });
          expect(pages(), cursors.join(" ")).toBe(asked);
        }
      })
  );

  it.effect("ends on a null or an empty cursor", () =>
    Effect.gen(function* () {
      for (const cursors of [
        ["a", null],
        ["a", ""],
      ]) {
        const { client, pages } = paging(cursors);

        expect(Exit.isSuccess(yield* listedBy(client))).toBe(true);
        expect(pages()).toBe(2);
      }
    })
  );
});

interface Scripted {
  readonly runtime: Interface;
  readonly asked: readonly string[];
}

const boatLimits = {
  activeSandboxes: 0,
  maxActiveSandboxes: 4,
  machineTypes: [
    { type: "small", available: true },
    { type: "default", available: true },
  ],
};

const scriptedBoat = (
  answer: (route: string, params: URLSearchParams) => Response | undefined
): Effect.Effect<Scripted, never, Scope.Scope> =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const apiKeyFile = path.join(dir, "key");
    const asked: string[] = [];

    writeFileSync(apiKeyFile, "fake\n", { mode: 0o600 });

    const client = HttpClient.make((request, url) =>
      Effect.sync(() => {
        const route = `${request.method} ${url.pathname.replace(/^\/api\/v1/u, "")}`;

        asked.push(route);

        return HttpClientResponse.fromWeb(
          request,
          answer(route, url.searchParams) ??
            (route === "GET /saved-snapshots/operator-base"
              ? Response.json({
                  snapshot: {
                    name: "operator-base",
                    status: "ready",
                    snapshotId: "frozen",
                  },
                })
              : undefined) ??
            (route === "GET /limits"
              ? Response.json(boatLimits)
              : Response.json(
                  { error: { code: "not_found", message: "no route" } },
                  { status: 404 }
                ))
        );
      })
    );

    const runtime = yield* make(
      { apiKeyFile, api: "https://boat.test/api/v1" },
      { id: "boat", stateDir: dir }
    ).pipe(Effect.provideService(HttpClient.HttpClient, client));

    return { runtime, asked };
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

const safe = {
  id: "bx1",
  state: "ready",
  type: "small",
  monitoring: false,
  holdsCreatorLogins: false,
};

const sandboxIn = (state: string, type = "small") =>
  Response.json({ sandbox: { ...safe, state, type } });

const bx1 = {
  name: "dev",
  instance: "a".repeat(32),
  handle: Handle.make("bx1"),
};

it.effect(
  "ends a make whose create boat never answers before the step deadline",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dispatched = yield* Deferred.make<undefined>();

        const { runtime } = yield* scriptedBoat((route) => {
          if (route === "POST /sandboxes") {
            Deferred.doneUnsafe(dispatched, Effect.undefined);

            return new Response(new ReadableStream());
          }

          return route === "GET /sandboxes"
            ? Response.json({ sandboxes: [] })
            : undefined;
        });

        const making = yield* Effect.forkChild(made(runtime, "dev"));
        yield* Deferred.await(dispatched);
        yield* TestClock.adjust("4 minutes");
        expect(failureOf(making.pollUnsafe())).toMatchObject({
          _tag: "Internal",
        });
      })
    )
);

describe("a boat make of sizes no type gives", () => {
  it.effect("is Unsizable, naming the types and the sizes asked", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { runtime, asked } = yield* scriptedBoat(() => undefined);

        const refused = yield* Effect.flip(
          runtime.make(
            {
              name: "dev",
              instance: bx1.instance,
              cpu: 1,
              memoryMiB: 4096,
              diskGiB: 80,
            },
            { _tag: "image", image }
          )
        );

        expect(refused).toMatchObject({ _tag: "Unsizable" });
        expect(refused.message).toContain(
          "and dev was asked 1 vCPU, 4G of RAM and 80G of disk"
        );
        expect(
          asked.filter((route) => route === "POST /sandboxes")
        ).toHaveLength(0);
      })
    )
  );
});

describe("a boat make of a type the account's plan no longer offers", () => {
  it.effect("is Capacity, which moves the create to the next host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { runtime, asked } = yield* scriptedBoat((route) =>
          route === "POST /sandboxes"
            ? Response.json(
                {
                  error: {
                    code: "machine_class_plan_required",
                    message: "this machine type needs a higher plan",
                  },
                },
                { status: 403 }
              )
            : undefined
        );

        const refused = yield* Effect.flip(
          runtime.make(
            { name: "dev", instance: bx1.instance, ...initialSizes },
            { _tag: "image", image }
          )
        );

        expect(refused).toMatchObject({ _tag: "Capacity" });
        expect(
          asked.filter((route) => route === "POST /sandboxes")
        ).toHaveLength(1);
      })
    )
  );
});

it.effect(
  "a ready sandbox reads unknown during a stop and running after it fails",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sandboxes = ["pending", "failing", "failed"].map((status) => ({
          id: status,
          state: "ready",
          monitoring: false,
          holdsCreatorLogins: false,
          stop: { status },
        }));

        const { runtime } = yield* scriptedBoat((route) =>
          route === "GET /sandboxes" ? Response.json({ sandboxes }) : undefined
        );

        const machines = sandboxes.map(({ id }) => ({
          ...bx1,
          name: id,
          handle: Handle.make(id),
        }));

        expect(
          Object.fromEntries(yield* runtime.observe(machines))
        ).toStrictEqual({
          pending: "unknown",
          failing: "unknown",
          failed: "running",
        });
      })
    )
);

const throttle = (seconds: string) =>
  new Response(null, {
    status: 429,
    headers: { "retry-after": seconds },
  });

it.effect(
  "confirms page misses and label matches by ID without letting a stalled read hide healthy peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pages = [
          throttle("3"),
          Response.json({
            sandboxes: [safe],
            pageInfo: { nextCursor: "next" },
          }),
          Response.json({ sandboxes: [{ ...safe, id: "later" }] }),
        ];

        const replies = new Map([
          ["GET /sandboxes/stalled", throttle("30")],
          [
            "GET /sandboxes/found",
            Response.json({
              sandbox: { ...safe, id: "found", monitoring: true },
            }),
          ],
          [
            "GET /sandboxes/skipped",
            Response.json({
              sandbox: { ...safe, id: "skipped", state: "archived" },
            }),
          ],
          ["GET /sandboxes/wrong", Response.json({ sandbox: safe })],
        ]);

        const { runtime } = yield* scriptedBoat((route, params) => {
          if (route !== "GET /sandboxes") {
            return replies.get(route);
          }

          const labels = params.getAll("label");

          return labels.includes("cbx-host=boat") &&
            labels.includes("cbx-instance=not-listed")
            ? Response.json({ sandboxes: [{ ...safe, id: "found" }] })
            : pages.shift();
        });

        const known = [
          "bx1",
          "later",
          "stalled",
          "skipped",
          "wrong",
          "gone",
        ].map((id) => ({
          ...bx1,
          name: id,
          handle: Handle.make(id),
        }));

        const machines = [
          ...known,
          { name: "unresolved", instance: "not-listed" },
        ];

        const reading = yield* Effect.forkChild(
          runtime.observe(machines).pipe(inTime("boat"))
        );

        yield* TestClock.adjust(stateReadWait);
        const seen = yield* Fiber.join(reading);
        expect(
          Object.fromEntries(
            machines.map((machine) => [machine.name, stateIn(seen, machine)])
          )
        ).toStrictEqual({
          later: "running",
          bx1: "running",
          stalled: "unknown",
          skipped: "stopped",
          wrong: "unknown",
          gone: "missing",
          unresolved: "restricted",
        });
      })
    )
);

describe("a boat step's bound", () => {
  it.effect(
    "ends a start whose every resume is lost while boat moves the sandbox for minutes, within 10 minutes, failed Internal",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let movingFor = 0;

          const { runtime } = yield* scriptedBoat((route) => {
            if (route === "POST /sandboxes/bx1/resume") {
              movingFor = 1100;

              return new Response("<html>bad gateway</html>", { status: 502 });
            }

            if (route === "GET /sandboxes/bx1") {
              movingFor = Math.max(0, movingFor - 1);

              return sandboxIn(movingFor > 0 ? "provisioning" : "archived");
            }

            return undefined;
          });

          const ended = yield* endedWithin(runtime.start(bx1), "10 minutes");

          expect(ended, "ended within 10 minutes").toBeDefined();
          expect(failureOf(ended)).toMatchObject({ _tag: "Internal" });
        })
      )
  );
});

const resumes = (asked: readonly string[]) =>
  asked.filter((route) => route === "POST /sandboxes/bx1/resume");

describe("boat SSH authorization", () => {
  it.effect(
    "never authorizes a make after create or recovery shows a restriction or another size",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          for (const [lost, mismatch] of [
            [false, { monitoring: true }],
            [true, { monitoring: true }],
            [false, { type: "default" }],
            [true, { type: "default" }],
          ] as const) {
            const sandbox = {
              id: "bx1",
              state: "provisioning",
              ...mismatch,
            };

            const { runtime, asked } = yield* scriptedBoat((route) => {
              if (route === "POST /sandboxes") {
                return lost
                  ? new Response(null, { status: 502 })
                  : Response.json({ sandbox });
              }

              if (route === "GET /sandboxes") {
                return Response.json({ sandboxes: [sandbox] });
              }

              return route === "GET /sandboxes/bx1"
                ? sandboxIn("ready")
                : undefined;
            });

            expect(yield* Effect.flip(made(runtime, "dev"))).toMatchObject({
              _tag: "Internal",
            });
            expect(asked).not.toContain("POST /sandboxes/bx1/sshkey");
          }
        })
      )
  );

  it.effect(
    "a known size mismatch while hydrating or before any SSH key send fails make before setup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const mismatch = { ...safe, type: "default" };

          for (const [readings, allowed] of [
            [[{ ...mismatch, hydrated: false }], 0],
            [[safe, mismatch], 0],
            [[safe, { ...mismatch, hydrated: false }], 0],
            [[safe, safe, mismatch], 1],
          ] as const) {
            const reads = [...readings];

            const { runtime, asked } = yield* scriptedBoat((route) => {
              if (route === "POST /sandboxes") {
                return Response.json({ sandbox: safe });
              }

              if (route === "GET /sandboxes/bx1") {
                return Response.json({ sandbox: reads.shift() ?? safe });
              }

              return route === "POST /sandboxes/bx1/sshkey"
                ? new Response(null, { status: 429 })
                : undefined;
            });

            const ended = yield* endedWithin(made(runtime, "dev"), "1 minute");
            expect(failureOf(ended)).toMatchObject({ _tag: "Internal" });
            expect(
              asked.filter((route) => route === "POST /sandboxes/bx1/sshkey")
            ).toHaveLength(allowed);
          }
        })
      )
  );

  it.effect("an omitted or unknown type keeps the requested size", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { runtime } = yield* scriptedBoat((route) => {
          if (route === "POST /sandboxes/bx1/sshkey") {
            return Response.json({
              machineIp: "127.0.0.1",
              hostKey: "ssh-ed25519 AAAA",
            });
          }

          return route.includes("/sandboxes")
            ? Response.json({
                sandbox: {
                  ...safe,
                  type: route === "POST /sandboxes" ? undefined : "new",
                },
              })
            : undefined;
        });

        const machine = yield* runtime.make(
          { ...bx1, ...initialSizes },
          { _tag: "image", image }
        );

        expect(machine.sizes).toStrictEqual(initialSizes);
      })
    )
  );

  it.effect(
    "a later private GET cannot repair a denied resume, lost answer or hydration poll",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const alarm = {
            ...safe,
            state: "provisioning",
            holdsCreatorLogins: true,
          };

          for (const [entry, resume, read] of [
            ["accepted", alarm, safe],
            ["lost", undefined, alarm],
            ["hydrating", null, { ...safe, hydrated: false, monitoring: true }],
            ["omitted", null, { ...safe, monitoring: undefined }],
            ["null", null, { ...safe, holdsCreatorLogins: null }],
            ["wrong id", null, { ...safe, id: "other" }],
          ] as const) {
            const reads = [read];

            const { runtime, asked } = yield* scriptedBoat((route) => {
              if (route === "POST /sandboxes/bx1/resume") {
                return resume === undefined
                  ? new Response(null, { status: 502 })
                  : Response.json({ sandbox: resume });
              }

              return route === "GET /sandboxes/bx1"
                ? Response.json({ sandbox: reads.shift() ?? safe })
                : undefined;
            });

            const ended = yield* endedWithin(runtime.start(bx1), "10 minutes");
            expect(failureOf(ended), entry).toMatchObject({ _tag: "Internal" });
            expect(resumes(asked)).toHaveLength(1);
            expect(asked).not.toContain("POST /sandboxes/bx1/sshkey");
          }
        })
      )
  );

  it.effect("a restriction only in the allocation read prevents a wake", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const readings = [false, true];

        const { runtime, asked } = yield* scriptedBoat((route) =>
          route === "GET /sandboxes/bx1"
            ? Response.json({
                sandbox: {
                  ...safe,
                  state: "archived",
                  monitoring: readings.shift() ?? false,
                },
              })
            : undefined
        );

        const host = yield* runner({ runtime: () => runtime }).pipe(
          Effect.provide(NodeServices.layer)
        );

        const report = yield* finished(host, {
          _tag: "start",
          machine: { ...bx1, ...initialSizes },
          wake: true,
          machines: [],
        });

        expect(report).toMatchObject({
          status: "failed",
          error: { _tag: "Internal" },
        });
        expect(resumes(asked)).toHaveLength(0);
      })
    )
  );

  it.effect(
    "a stop-first refusal needs a running read of the same sandbox and never resends resume",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          for (const state of ["ready", "archived"]) {
            const { runtime, asked } = yield* scriptedBoat((route) => {
              if (route === "POST /sandboxes/bx1/resume") {
                return Response.json(
                  { code: "sandbox_running_stop_first" },
                  { status: 409 }
                );
              }

              if (route === "GET /sandboxes/bx1") {
                return sandboxIn(state);
              }

              return route === "POST /sandboxes/bx1/sshkey"
                ? Response.json({
                    machineIp: "127.0.0.1",
                    hostKey: "ssh-ed25519 AAAA",
                  })
                : undefined;
            });

            expect(yield* Effect.isSuccess(runtime.start(bx1))).toBe(
              state === "ready"
            );
            expect(resumes(asked)).toHaveLength(1);
          }
        })
      )
  );

  it.effect(
    "a refusal after make or an unusable address after start means guest transport is unavailable",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let madeOnce = false;

          const { runtime } = yield* scriptedBoat((route) => {
            if (route === "POST /sandboxes/bx1/sshkey") {
              return madeOnce
                ? Response.json({ hostKey: "ssh-ed25519 AAAA" })
                : new Response(null, { status: 403 });
            }

            return route.includes("/sandboxes")
              ? sandboxIn("ready")
              : undefined;
          });

          const failure = { _tag: "GuestUnavailable", reason: "transport" };
          expect(yield* Effect.flip(made(runtime, "dev"))).toMatchObject(
            failure
          );
          madeOnce = true;
          expect(yield* Effect.flip(runtime.start(bx1))).toMatchObject(failure);
        })
      )
  );
});

describe("a reserved Boat save", () => {
  const copy = { name: "build", instance: instanceOf("build") };
  const name = `cbx-${copy.instance}`;
  const target = { ...copy, handle: Handle.make(name) };
  const uncertain = { ...target, unconfirmed: true as const };

  const snapshot = {
    name,
    status: "ready",
    snapshotId: "frozen",
    sourceSandboxId: bx1.handle,
  };

  for (const [status, code, sends, cleanup] of [
    [429, undefined, 6, "done"],
    [429, "malformed", 1, "Conflict"],
    [429, "IP_RATE_LIMIT_EXCEEDED", 6, "done"],
    [429, "rate_limited", 1, "done"],
    [409, "save_in_progress", 1, "Conflict"],
    [429, "save_in_progress", 1, "Conflict"],
    [503, "sandbox_starting", 1, "Conflict"],
    [202, undefined, 1, "Conflict"],
  ] as const) {
    it.effect(
      `HTTP ${status} ${code ?? "without JSON"}: ${sends} sends, cleanup ${cleanup}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const sent = yield* Deferred.make<undefined>();

            const { runtime, asked } = yield* scriptedBoat((route) => {
              if (route === "POST /saved-snapshots") {
                Deferred.doneUnsafe(sent, Effect.undefined);

                if (code === undefined || code === "malformed") {
                  return new Response(code === undefined ? null : "not JSON", {
                    status,
                  });
                }

                if (status === 409) {
                  return Response.json(
                    { code: "conflict", error: { code } },
                    { status }
                  );
                }

                return Response.json(
                  status === 429
                    ? { code, error: "rate or save" }
                    : { error: { code } },
                  { status }
                );
              }

              return route === "GET /sandboxes/bx1"
                ? sandboxIn("archived")
                : undefined;
            });

            const publishing = yield* Effect.forkChild(
              runtime.publish(bx1, copy)
            );

            yield* Deferred.await(sent);
            yield* TestClock.adjust("1 minute");
            expect(yield* Effect.flip(Fiber.join(publishing))).toMatchObject({
              _tag: "Internal",
            });
            expect(
              asked.filter((route) => route === "POST /saved-snapshots")
            ).toHaveLength(sends);
            expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(cleanup);
          })
        )
    );
  }

  it.effect(
    "never publishes or deletes a different ID after Boat identifies a save",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let sent = false;

          const { runtime, asked } = yield* scriptedBoat((route) => {
            if (route === "POST /saved-snapshots") {
              sent = true;

              return Response.json(
                { snapshot: { ...snapshot, status: undefined } },
                { status: 202 }
              );
            }

            if (sent && route === `GET /saved-snapshots/${name}`) {
              return Response.json({
                snapshot: { ...snapshot, snapshotId: "different" },
              });
            }

            return route === "GET /sandboxes/bx1"
              ? sandboxIn("archived")
              : undefined;
          });

          expect(yield* outcome(runtime.publish(bx1, copy))).toBe("Internal");
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Internal"
          );
          expect(asked).not.toContain(`DELETE /saved-snapshots/${name}`);
        })
      )
  );

  it.effect(
    "an ID first reported after DELETE protects the replacement on retry",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const replies = [
            undefined,
            undefined,
            { ...snapshot, snapshotId: undefined },
            snapshot,
            { ...snapshot, snapshotId: "different" },
          ];

          const { runtime, asked } = yield* scriptedBoat((route) => {
            if (route === `GET /saved-snapshots/${name}`) {
              const next = replies.shift();

              return next === undefined
                ? undefined
                : Response.json({ snapshot: next });
            }

            if (route === "GET /sandboxes/bx1") {
              return sandboxIn("archived");
            }

            return route.includes("/saved-snapshots")
              ? Response.json({})
              : undefined;
          });

          expect(yield* outcome(runtime.publish(bx1, copy))).toBe("Internal");
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Conflict"
          );
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Internal"
          );
          expect(
            asked.filter((route) => route.startsWith("DELETE"))
          ).toHaveLength(1);
        })
      )
  );

  it.effect(
    "remembers a late save's ID across a lost DELETE and never deletes its replacement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent = yield* Deferred.make<undefined>();
          let found: typeof snapshot | undefined;

          const { runtime, asked } = yield* scriptedBoat((route) => {
            if (route === "POST /saved-snapshots") {
              return Response.json({ code: "unknown" }, { status: 503 });
            }

            if (
              route === `GET /saved-snapshots/${name}` &&
              found !== undefined
            ) {
              return Response.json({ snapshot: found });
            }

            if (route === `DELETE /saved-snapshots/${name}`) {
              if (found?.snapshotId !== snapshot.snapshotId) {
                found = undefined;

                return Response.json({});
              }

              Deferred.doneUnsafe(sent, Effect.undefined);
              found = { ...snapshot, snapshotId: "replacement" };

              return new Response(null, { status: 502 });
            }

            return route === "GET /sandboxes/bx1"
              ? sandboxIn("archived")
              : undefined;
          });

          yield* Effect.flip(runtime.publish(bx1, copy));
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Conflict"
          );
          found = { ...snapshot, status: "saving" };
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Conflict"
          );
          found = undefined;
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Conflict"
          );
          found = { ...snapshot, snapshotId: "other" };
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Internal"
          );
          found = { ...snapshot, sourceSandboxId: Handle.make("other") };
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Internal"
          );
          found = snapshot;

          const deleting = yield* Effect.forkChild(
            runtime.deleteCopy(uncertain)
          );

          yield* Deferred.await(sent);
          yield* TestClock.adjust("1 minute");
          expect(yield* outcome(Fiber.join(deleting))).toBe("Internal");
          expect(found?.snapshotId).toBe("replacement");
          expect(yield* outcome(runtime.deleteCopy(uncertain))).toBe(
            "Internal"
          );
          found = undefined;
          yield* runtime.deleteCopy(uncertain);
          yield* runtime.deleteCopy(target);
          found = snapshot;
          yield* runtime.deleteCopy(uncertain);
          expect(yield* outcome(runtime.deleteCopy(target))).toBe("Internal");
          expect(
            asked.filter((route) => route.startsWith("DELETE"))
          ).toStrictEqual([`DELETE /saved-snapshots/${name}`]);
        })
      )
  );

  it.effect(
    "a restricted builder prevents a save retry and frees its name for a fresh publication",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const busy = yield* Deferred.make<undefined>();
          const sandbox = { ...safe, state: "archived", hydrated: false };
          let sends = 0;

          const { runtime } = yield* scriptedBoat((route) => {
            if (route === "GET /sandboxes/bx1") {
              return Response.json({ sandbox });
            }

            if (route === "POST /saved-snapshots") {
              sends += 1;

              if (sends === 1) {
                sandbox.monitoring = true;
                Deferred.doneUnsafe(busy, Effect.undefined);

                return new Response(null, { status: 429 });
              }

              return Response.json({});
            }

            if (route === `GET /saved-snapshots/${name}` && sends === 2) {
              return Response.json({ snapshot });
            }

            return undefined;
          });

          const first = yield* Effect.forkChild(runtime.publish(bx1, copy));
          yield* Deferred.await(busy);
          yield* TestClock.adjust("1 minute");
          expect(yield* Effect.flip(Fiber.join(first))).toMatchObject({
            _tag: "Internal",
          });
          expect(sends).toBe(1);

          sandbox.monitoring = false;
          expect(yield* runtime.publish(bx1, copy)).toBe(name);
        })
      )
  );
});

describe("a boat refusal that asks to be waited out", () => {
  it.effect(
    "is a bare 429, waited as its Retry-After asks, and the call sent again once that wait ends",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let throttled = 1;
          let state = "archived";

          const { runtime, asked } = yield* scriptedBoat((route) => {
            if (route === "POST /sandboxes/bx1/resume") {
              if (throttled > 0) {
                throttled -= 1;

                return new Response(null, {
                  status: 429,
                  headers: { "retry-after": "2" },
                });
              }

              state = "ready";

              return Response.json({ sandbox: null }, { status: 202 });
            }

            if (route === "GET /sandboxes/bx1") {
              return sandboxIn(state);
            }

            return route === "POST /sandboxes/bx1/sshkey"
              ? Response.json({
                  sshEndpoint: "127.0.0.1:2222",
                  hostKey: "ssh-ed25519 AAAA",
                })
              : undefined;
          });

          const starting = yield* Effect.forkChild(runtime.start(bx1));

          yield* TestClock.adjust("1999 millis");
          expect(resumes(asked), "before its wait").toHaveLength(1);

          yield* TestClock.adjust("1 millis");
          expect(
            resumes(asked),
            "once it waited 2 seconds, no more"
          ).toHaveLength(2);

          yield* TestClock.adjust("1 minute");

          const ended = starting.pollUnsafe();

          expect(
            ended !== undefined && Exit.isSuccess(ended),
            String(failureOf(ended))
          ).toBe(true);
          expect(resumes(asked)).toHaveLength(2);
        })
      )
  );

  it.effect(
    "is not a 429 that says the account has no room, which is Capacity at its one send",
    () =>
      Effect.gen(function* () {
        for (const code of ["limit_reached", "rate_limited"]) {
          const { ended, asked } = yield* Effect.scoped(
            Effect.gen(function* () {
              const scripted = yield* scriptedBoat((route) =>
                route === "POST /sandboxes"
                  ? Response.json(
                      {
                        error: {
                          code,
                          message: "the concurrent-sandbox cap",
                        },
                      },
                      { status: 429, headers: { "retry-after": "30" } }
                    )
                  : undefined
              );

              return {
                ...scripted,
                ended: yield* endedWithin(
                  made(scripted.runtime, "dev"),
                  "1 minute"
                ),
              };
            })
          );

          expect(failureOf(ended), code).toMatchObject({ _tag: "Capacity" });
          expect(
            asked.filter((route) => route === "POST /sandboxes"),
            code
          ).toHaveLength(1);
        }
      })
  );
});

const lostStart = (takes: boolean, movingReads = 0) =>
  Effect.gen(function* () {
    let state = "archived";
    let moving = 0;

    const scripted = yield* scriptedBoat((route) => {
      if (route === "POST /sandboxes/bx1/resume") {
        state = takes ? "ready" : state;
        moving = takes ? movingReads : 0;

        return new Response("<html>bad gateway</html>", { status: 502 });
      }

      if (route === "GET /sandboxes/bx1") {
        if (moving > 0) {
          moving -= 1;

          return sandboxIn("resuming");
        }

        return sandboxIn(state);
      }

      return route === "POST /sandboxes/bx1/sshkey"
        ? Response.json({
            sshEndpoint: "127.0.0.1:2222",
            hostKey: "ssh-ed25519 AAAA",
          })
        : undefined;
    });

    return {
      ...scripted,
      ended: yield* endedWithin(scripted.runtime.start(bx1), "10 minutes"),
    };
  });

describe("a boat create whose first answer is lost", () => {
  it.effect(
    "never allows another placement, even if a listing or resend reports no room",
    () =>
      Effect.gen(function* () {
        for (const [refuses, sends] of [
          ["GET /sandboxes", 1],
          ["POST /sandboxes", 2],
          [undefined, 3],
        ] as const) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              let sent = false;

              const { runtime, asked } = yield* scriptedBoat((route) => {
                if (sent && route === refuses) {
                  return Response.json(
                    { error: { code: "limit_reached", message: "no room" } },
                    { status: 429 }
                  );
                }

                if (route === "POST /sandboxes") {
                  sent = true;

                  return new Response("bad gateway", { status: 502 });
                }

                return route === "GET /sandboxes"
                  ? Response.json({ sandboxes: [] })
                  : undefined;
              });

              const ended = yield* endedWithin(
                made(runtime, "dev"),
                "5 minutes"
              );

              expect(failureOf(ended), refuses).toMatchObject({
                _tag: "Internal",
              });
              expect(
                asked.filter((route) => route === "POST /sandboxes")
              ).toHaveLength(sends);
            })
          );
        }
      })
  );
});

describe("a boat create boat says is in progress under its key", () => {
  it.effect(
    "is looked for by its labels, and fails at its one send when boat lists nothing of it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { runtime, asked } = yield* scriptedBoat((route) => {
            if (route === "POST /sandboxes") {
              return Response.json(
                {
                  error: {
                    code: "idempotency_in_progress",
                    message: "a request with this key is in progress",
                  },
                },
                { status: 409 }
              );
            }

            return route === "GET /sandboxes"
              ? Response.json({ sandboxes: [] })
              : undefined;
          });

          const ended = yield* endedWithin(made(runtime, "dev"), "5 minutes");

          expect(failureOf(ended), "ended within 5 minutes").toBeDefined();
          expect(
            asked.filter((route) => route === "POST /sandboxes")
          ).toHaveLength(1);
          expect(
            asked.filter((route) => route === "GET /sandboxes").length
          ).toBeGreaterThan(0);
        })
      )
  );
});

describe("a boat start whose answer is lost", () => {
  it.effect(
    "answers Missing without another resume when the disk is gone",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          for (const sandbox of [
            undefined,
            { ...safe, state: "cancelled" },
            { ...safe, state: "archived", dataExpiredAt: "2026-01-01" },
          ]) {
            const { runtime, asked } = yield* scriptedBoat((route) => {
              if (route === "POST /sandboxes/bx1/resume") {
                return new Response(null, { status: 502 });
              }

              return route === "GET /sandboxes/bx1" && sandbox !== undefined
                ? Response.json({ sandbox })
                : undefined;
            });

            expect(yield* Effect.flip(runtime.start(bx1))).toMatchObject({
              _tag: "Missing",
            });
            expect(resumes(asked)).toHaveLength(1);
          }
        })
      )
  );

  it.effect(
    "reads the sandbox until it rests, and sends no resume again once it runs",
    () =>
      Effect.gen(function* () {
        for (const movingReads of [0, 2]) {
          const { asked, ended } = yield* Effect.scoped(
            lostStart(true, movingReads)
          );

          expect(
            ended !== undefined && Exit.isSuccess(ended),
            `${movingReads} reads moving: ${String(failureOf(ended))}`
          ).toBe(true);
          expect(resumes(asked), `${movingReads} reads moving`).toHaveLength(1);
        }
      })
  );

  it.effect(
    "sends the resume again while the sandbox rests stopped, three sends in all",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { asked, ended } = yield* lostStart(false);

          expect(failureOf(ended)).toMatchObject({ _tag: "Internal" });
          expect(String(failureOf(ended))).toContain("none of 3 starts");
          expect(resumes(asked)).toHaveLength(3);
        })
      )
  );
});

describe("a boat resize refused as running while boat reads the sandbox archived", () => {
  it.effect(
    "waits a poll between tries, and fails after three, naming boat's refusal",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { runtime, asked } = yield* scriptedBoat((route) => {
            if (route === "POST /sandboxes/bx1/resume") {
              if (resumes(asked).length > 20) {
                throw new Error("the resize sent its resume past 20 times");
              }

              return Response.json(
                {
                  error: {
                    code: "sandbox_running_stop_first",
                    message: "stop the sandbox first",
                  },
                },
                { status: 409 }
              );
            }

            return route === "GET /sandboxes/bx1"
              ? sandboxIn("archived")
              : undefined;
          });

          const resizing = yield* Effect.forkChild(
            runtime.resize({ ...bx1, ...initialSizes }, grownSizes)
          );

          yield* TestClock.adjust("100 millis");
          expect(resumes(asked)).toHaveLength(1);

          yield* TestClock.adjust("1 minute");

          const failed = failureOf(resizing.pollUnsafe());

          expect(failed).toMatchObject({ _tag: "Internal" });
          expect(String(failed)).toContain("sandbox_running_stop_first");
          expect(resumes(asked)).toHaveLength(3);
        })
      )
  );
});

it.effect(
  "even a positive only in the accepted retype ends the attempt and stops the new machine",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let running = false;

        const { runtime, asked } = yield* scriptedBoat((route) => {
          if (route === "POST /sandboxes/bx1/resume") {
            running = true;

            return Response.json({
              sandbox: { ...safe, state: "provisioning", monitoring: true },
            });
          }

          if (route === "POST /sandboxes/bx1/stop") {
            running = false;

            return Response.json({});
          }

          return route === "GET /sandboxes/bx1"
            ? sandboxIn(
                running ? "ready" : "archived",
                running ? "default" : "small"
              )
            : undefined;
        });

        const ended = yield* endedWithin(
          runtime.resize({ ...bx1, ...initialSizes }, grownSizes),
          "10 minutes"
        );

        expect(failureOf(ended)).toMatchObject({ _tag: "Internal" });
        expect(resumes(asked)).toHaveLength(1);
        expect(running).toBe(false);
      })
    )
);

describe("a boat resize of a sandbox boat moves", () => {
  it.effect("reads it a poll apart until it rests", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const readAt: number[] = [];

        const { runtime } = yield* scriptedBoat((route) => {
          if (route !== "GET /sandboxes/bx1") {
            return undefined;
          }

          readAt.push(clock.currentTimeMillisUnsafe());

          return readAt.length > 3
            ? sandboxIn("archived", "default")
            : sandboxIn("resuming");
        });

        const ended = yield* endedWithin(
          runtime.resize({ ...bx1, ...initialSizes }, grownSizes),
          "1 minute"
        );

        expect(
          ended !== undefined && Exit.isSuccess(ended),
          String(failureOf(ended))
        ).toBe(true);
        expect(
          readAt.slice(1).map((at, index) => at - (readAt[index] ?? 0))
        ).toStrictEqual([500, 500, 500]);
      })
    )
  );
});

describe("boat's ssh endpoint", () => {
  it("reads a host and a port, an IPv6 host in brackets, and refuses one that names no port", () => {
    const hostKey = "ssh-ed25519 AAAA";

    const read = (sshEndpoint: string | null, machineIp: string | null) =>
      endpointOf({ sshEndpoint, machineIp, hostKey });

    expect(read("203.0.113.7:19033", null)).toStrictEqual({
      host: "203.0.113.7",
      port: 19_033,
    });
    expect(read("[2001:db8::1]:19033", null)).toStrictEqual({
      host: "2001:db8::1",
      port: 19_033,
    });
    expect(read(null, "2001:db8::2")).toStrictEqual({
      host: "2001:db8::2",
      port: 22,
    });

    for (const refused of [
      "2001:db8::1",
      "[2001:db8::1]",
      "203.0.113.7",
      "203.0.113.7:",
      "203.0.113.7:ssh",
      "203.0.113.7:70000",
      ":22",
    ]) {
      expect(read(refused, "2001:db8::2"), refused).toBeUndefined();
    }

    expect(read(null, null)).toBeUndefined();
  });
});

describe("the host's boat key", () => {
  it.live(
    "is made readable by its owner alone, in a directory only its owner can enter",
    () =>
      onBoat(({ dir }) =>
        Effect.sync(() => {
          const keys = path.join(dir, "state", "boat");

          expect(statSync(keys).mode & 0o777).toBe(0o700);
          expect(statSync(path.join(keys, "id_ed25519")).mode & 0o777).toBe(
            0o600
          );
        })
      ),
    30_000
  );

  it.live(
    "or its folder, found open to others, stops the host from starting and says how to mend it",
    () =>
      Effect.gen(function* () {
        for (const { folder, key, says } of [
          {
            folder: 0o700,
            key: 0o644,
            says: ["boat key /", "mode 644", "chmod 600"],
          },
          {
            folder: 0o700,
            key: 0o640,
            says: ["boat key /", "mode 640", "chmod 600"],
          },
          {
            folder: 0o755,
            key: 0o600,
            says: ["boat key folder", "mode 755", "chmod 700"],
          },
          {
            folder: 0o750,
            key: undefined,
            says: ["boat key folder", "mode 750", "chmod 700"],
          },
        ]) {
          const refused = yield* Effect.scoped(
            Effect.gen(function* () {
              const dir = yield* scratch;
              const boat = yield* fakeBoat({ dir });
              const keys = path.join(dir, "state", "boat");

              mkdirSync(keys, { recursive: true });
              chmodSync(keys, folder);

              if (key !== undefined) {
                execFileSync("ssh-keygen", [
                  "-q",
                  "-t",
                  "ed25519",
                  "-N",
                  "",
                  "-f",
                  path.join(keys, "id_ed25519"),
                ]);
                chmodSync(path.join(keys, "id_ed25519"), key);
              }

              return yield* Effect.flip(
                Layer.build(Layer.provide(boat.layer, services))
              );
            })
          );

          expect(refused).toMatchObject({ _tag: "CannotStart" });

          for (const said of says) {
            expect(refused.message).toContain(said);
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000
  );
});

const accepts = (api: string) =>
  Exit.isSuccess(
    Schema.decodeExit(BoatSettings)({
      apiKeyFile: "/etc/clankerbox/boat.key",
      api,
    })
  );

describe("the boat settings", () => {
  it("take an https API, and plain http only to a loopback address", () => {
    for (const api of [
      "https://boat.dev/api/v1",
      "http://127.0.0.1:8080",
      "http://localhost:8080",
      "http://[::1]:8080",
    ]) {
      expect(accepts(api), api).toBe(true);
    }

    for (const api of [
      "http://boat.dev/api/v1",
      "http://127.0.0.1.example.com",
      "http://127.0.0.1@example.com",
      "ws://127.0.0.1:8080",
      "boat.dev/api/v1",
    ]) {
      expect(accepts(api), api).toBe(false);
    }
  });
});

describe("a boat host whose API key file can't be read", () => {
  it.effect("refuses to start, naming the file and why", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* scratch;
        const apiKeyFile = path.join(dir, "missing.key");

        const refused = yield* Effect.flip(
          make(
            { apiKeyFile, api: "https://boat.test/api/v1" },
            {
              id: "boat",
              stateDir: dir,
            }
          )
        );

        expect(refused).toMatchObject({ _tag: "CannotStart" });
        expect(refused.message).toContain(apiKeyFile);
        expect(refused.message).toContain("NotFound");
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("no request is sent"))
        )
      )
    )
  );
});
