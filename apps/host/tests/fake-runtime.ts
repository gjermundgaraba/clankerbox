import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { access, cp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import {
  Capacity,
  Internal,
  RuntimeName,
  StartupHook,
  TransferFailed,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Reading } from "@gjermundgaraba/clankerbox-sdk";
import {
  frameMetadata,
  maxExecOptionsBytes,
} from "@gjermundgaraba/clankerbox-sdk/session-http";
import {
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
  Scope,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Claims from "../src/platform/boat/claims.ts";
import { rented, SweepEvery } from "../src/platform/boat/tombstones.ts";
import type { MarkedMachine } from "../src/platform/boat/tombstones.ts";
import { budgeted, checkRamBudget } from "../src/platform/smolvm/admission.ts";
import { traits as smolvm } from "../src/platform/smolvm/traits.ts";
import { traits as tart } from "../src/platform/tart/traits.ts";
import { Handle, missing, missingCopy, Runtime } from "../src/runtime.ts";
import type {
  Activation,
  Admission,
  Held,
  Identity,
  MachineState,
  Made,
  Observed,
  Interface,
  SharedCopies,
  RoomError,
  RuntimeError,
  Sizes,
  Sizing,
  Target,
} from "../src/runtime.ts";
import { allotted, inUse } from "../src/usage.ts";
import { guestRoots } from "./guest-roots.ts";
import { lateLandings } from "./late-landing.ts";
import type { Dropped, Faults } from "./runtime-contract.ts";

export type Operation =
  | "admit"
  | "capacity"
  | "create"
  | "start"
  | "stop"
  | "resize"
  | "sizes"
  | "delete"
  | "exec"
  | "publish"
  | "upload"
  | "download"
  | "probe"
  | "retire"
  | "deleteCopy";

export interface Preset {
  readonly traits: RuntimeTraits;
  readonly uname: "Linux" | "Darwin";

  readonly admit:
    | ((
        activation: Activation,
        observe: (machines: readonly Target[]) => Effect.Effect<Observed>,
        ramBudgetMib: number | undefined
      ) => Effect.Effect<void, RoomError>)
    | undefined;
  readonly capacity: (
    running: Parameters<typeof allotted>[0],
    unread: Parameters<typeof allotted>[1],
    ramBudgetMib: number | undefined
  ) => readonly Reading[];
  readonly owned: boolean;
  readonly cut: "ends" | "leaves";
  readonly stopsOnItsOwn: boolean;
}

export const fixed: RuntimeTraits = {
  runtime: RuntimeName.make("fixed"),
  platform: "linux",
};

export const presets = {
  smolvm: {
    traits: smolvm,
    uname: "Linux",

    admit: (activation, observe, ramBudgetMib) =>
      ramBudgetMib === undefined
        ? Effect.void
        : checkRamBudget(ramBudgetMib, activation, observe, 0),
    capacity: (running, unread, ramBudgetMib) =>
      ramBudgetMib === undefined
        ? allotted(running, unread)
        : budgeted(running, unread, ramBudgetMib),
    owned: false,
    cut: "ends",
    stopsOnItsOwn: false,
  },
  tart: {
    traits: tart,
    uname: "Darwin",

    admit: () => Effect.void,
    capacity: allotted,
    owned: false,
    cut: "leaves",
    stopsOnItsOwn: false,
  },
  fixed: {
    traits: fixed,
    uname: "Linux",

    admit: undefined,
    capacity: allotted,
    owned: true,
    cut: "leaves",
    stopsOnItsOwn: true,
  },
} as const satisfies Record<string, Preset>;

export type FakeRuntimeName = keyof typeof presets;

export interface FakeOptions {
  readonly shared?: boolean;
  readonly checkSize?: Interface["checkSize"];
  readonly dir: string;
  readonly as?: FakeRuntimeName | undefined;
  readonly traits?: RuntimeTraits | undefined;
  readonly owned?: Preset["owned"];
  readonly ramBudgetMib?: number | undefined;
  readonly onCall?: ((call: string) => void) | undefined;
}

const macLogin = "admin:x:501:20::/Users/admin:/bin/zsh\n";

const adminCommand = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      argv: Schema.Array(Schema.String),
      scriptBytes: Schema.optionalKey(Schema.Int),
      startup: Schema.optionalKey(StartupHook),
      user: Schema.Literal("admin"),
      env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    })
  )
);

export const withAdmin = (root: string) =>
  Stream.map((bytes: Uint8Array, index) => {
    if (index !== 2) {
      return bytes;
    }

    const options = adminCommand(new TextDecoder().decode(bytes.subarray(4)));

    if (Option.isNone(options)) {
      return bytes;
    }

    const { user, env, ...command } = options.value;
    const home = path.join(root, "home", "admin");

    return (
      frameMetadata(
        Option.some(
          JSON.stringify({
            ...command,
            cwd: home,
            env: { HOME: home, USER: user, LOGNAME: user, ...env },
          })
        ),
        maxExecOptionsBytes
      ) ?? bytes
    );
  });

const guestTools = [
  "awk",
  "cat",
  "chmod",
  "cp",
  "cut",
  "env",
  "grep",
  "ls",
  "mkdir",
  "mktemp",
  "mv",
  "nohup",
  "od",
  "rm",
  "setsid",
  "sh",
  "sleep",
  "tr",
];

const hostTool = (tool: string): string | undefined =>
  ["/usr/bin", "/bin"]
    .map((dir) => path.join(dir, tool))
    .find((file) => existsSync(file));

export const furnish = (root: string, stubs: string): void => {
  const bin = path.join(root, "usr", "bin");

  mkdirSync(path.join(root, "usr", "local"), { recursive: true });
  mkdirSync(path.join(root, "dev", "shm"), { recursive: true });
  mkdirSync(path.join(root, "var", "tmp"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(root, "etc"), { recursive: true });
  symlinkSync(stubs, path.join(root, "usr", "local", "bin"));
  symlinkSync(bin, path.join(root, "bin"));

  for (const tool of guestTools) {
    const file = hostTool(tool);

    if (file !== undefined) {
      symlinkSync(file, path.join(bin, tool));
    }
  }
};

export const writeStubs = (dir: string, uname = "Linux"): string => {
  const bin = path.join(dir, "bin");

  mkdirSync(bin, { recursive: true });

  const stubs: ReadonlyArray<readonly [string, string]> = [
    ["uname", `echo ${uname}`],
    ["sync", ":"],
    [
      "sudo",
      [
        "user=root",
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        "    -n | -H) shift ;;",
        "    -u) user=$2; shift 2 ;;",
        "    --) shift; break ;;",
        "    *) break ;;",
        "  esac",
        "done",
        'if ! grep -q "^$user:" "$CLANKERBOX_ROOT/etc/passwd" 2>/dev/null; then',
        '  echo "sudo: unknown user $user" >&2',
        "  exit 1",
        "fi",
        'HOME=$CLANKERBOX_ROOT/home/$user CLANKERBOX_USER=$user exec "$@"',
      ].join("\n"),
    ],
    ["perl", `echo "perl $3" >>"$CLANKERBOX_ROOT/calls"`],
    ["apt-get", `echo "apt-get $*" >>"$CLANKERBOX_ROOT/calls"`],
    [
      "useradd",
      [
        `echo "useradd $*" >>"$CLANKERBOX_ROOT/calls"`,
        "for user do :; done",
        'mkdir -p "$CLANKERBOX_ROOT/etc" "$CLANKERBOX_ROOT/home/$user"',
        'echo "$user:x:1000:1000::/home/$user:/bin/sh" >>"$CLANKERBOX_ROOT/etc/passwd"',
      ].join("\n"),
    ],
    [
      "ssh-keygen",
      [
        `echo "ssh-keygen $*" >>"$CLANKERBOX_ROOT/calls"`,
        `mkdir -p "$CLANKERBOX_ROOT/etc/ssh"`,
        `key=$(od -An -N12 -tx1 /dev/urandom | tr -d ' \\n')`,
        `: >"$CLANKERBOX_ROOT/etc/ssh/ssh_host_ed25519_key"`,
        `echo "ssh-ed25519 AAAA$key root@stub" >"$CLANKERBOX_ROOT/etc/ssh/ssh_host_ed25519_key.pub"`,
      ].join("\n"),
    ],
  ];

  for (const [name, body] of stubs) {
    const file = path.join(bin, name);

    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }

  return bin;
};

interface FakeMachine {
  state: MachineState;
  sizes: Sizing;
  readonly name: string;
  readonly root: string;
  readonly instance: string;
  readonly handle: Handle;
  readonly marked: boolean;
}

interface FakeCopy {
  readonly name: string;
  readonly instance: string;
  readonly of: Handle | undefined;
}

const decodeKept = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        handle: Handle,
        name: Schema.String,
        instance: Schema.String,
        of: Schema.NullOr(Handle),
      })
    )
  )
);

const minted = (prefix: string): Handle =>
  Handle.make(`${prefix}-${randomUUID().slice(0, 13)}`);

const sizesOf = ({ cpu, memoryMiB, diskGiB }: Sizes): Sizes => ({
  cpu,
  memoryMiB,
  diskGiB,
});

type Injection<O extends Operation> =
  | { readonly kind: "fail"; readonly error: FailureOf<O> }
  | { readonly kind: "die"; readonly message: string }
  | {
      readonly kind: "hold";
      readonly entered: Deferred.Deferred<undefined>;
      readonly until: Deferred.Deferred<undefined>;
      readonly runsOn: boolean;
      readonly fails: FailureOf<O> | undefined;
    };

type Injections = { readonly [O in Operation]: Array<Injection<O>> };

type Calls = Omit<Interface, "admission"> &
  Admission &
  Record<"upload" | "download" | "probe" | "retire", SharedCopies["probe"]> &
  Record<"create", Interface["make"]>;

type FailureOf<O extends Operation> = Calls[O] extends (
  ...args: never
) => Effect.Effect<unknown, infer E, unknown>
  ? E
  : never;

const uninterruptibleWrite = <A>(write: () => Promise<A>) =>
  Effect.uninterruptible(Effect.promise(write));

class ByName {
  readonly #held: Map<Handle, FakeMachine>;

  constructor(held: Map<Handle, FakeMachine>) {
    this.#held = held;
  }

  get size(): number {
    return this.#held.size;
  }

  get(name: string): FakeMachine | undefined {
    return this.#held
      .values()
      .toArray()
      .findLast((machine) => machine.name === name);
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  keys(): IterableIterator<string> {
    return this.#held.values().map(({ name }) => name);
  }

  values(): IterableIterator<FakeMachine> {
    return this.#held.values();
  }

  clear(): void {
    this.#held.clear();
  }
}

const derivedCopyHandle = (copy: Identity) =>
  Handle.make(`copy-${copy.instance}`);

export const fakeRuntime = (options: FakeOptions) => {
  const machines = new Map<Handle, FakeMachine>();
  const images = new Map<string, string>();
  const calls: string[] = [];
  const activations: Activation[] = [];
  const observed: Array<readonly string[]> = [];

  const injections: Injections = {
    admit: [],
    upload: [],
    download: [],
    probe: [],
    retire: [],
    capacity: [],
    create: [],
    start: [],
    stop: [],
    resize: [],
    sizes: [],
    delete: [],
    exec: [],
    publish: [],
    deleteCopy: [],
  };

  const observeFailures: Array<RuntimeError | "hang" | "die"> = [];
  const findFailures = new Map<string, RuntimeError>();
  const searches: string[] = [];
  const partialResizes: RuntimeError[] = [];
  const removals: string[] = [];

  const observeHolds: Array<{
    readonly entered: Deferred.Deferred<undefined>;
    readonly until: Deferred.Deferred<undefined>;
    readonly reading: readonly string[] | undefined;
    readonly when: "before" | "after";
  }> = [];

  const preset: Preset = presets[options.as ?? "smolvm"];
  const traits = options.traits ?? preset.traits;
  const owned = options.owned ?? preset.owned;
  const lateMakes = lateLandings();
  const dropped = new Set<Dropped>();
  let quotaOn = false;
  const { admit } = preset;

  const record = (entry: string) => {
    calls.push(entry);
    options.onCall?.(entry);
  };

  const inject = <O extends Operation>(
    operation: O,
    injection: Injection<O>
  ) => {
    injections[operation].push(injection);
  };

  const call = <O extends Operation, A, E, R>(
    operation: O,
    resource: { readonly name: string },
    body: Effect.Effect<A, E, R>,
    leftByFailure?: () => void
  ): Effect.Effect<A, E | FailureOf<O>, R> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend((): Effect.Effect<A, E | FailureOf<O>, R> => {
        record(`${operation} ${resource.name}`);

        const injection = injections[operation].shift();

        if (injection === undefined) {
          return restore(body);
        }

        if (injection.kind === "hold") {
          const { fails } = injection;

          const ending: Effect.Effect<A, E | FailureOf<O>, R> =
            fails === undefined
              ? body
              : Effect.suspend(() => {
                  leftByFailure?.();

                  return Effect.fail(fails);
                });

          const held = Effect.andThen(
            Effect.andThen(
              Deferred.succeed(injection.entered, undefined),
              Deferred.await(injection.until)
            ),
            ending
          );

          return injection.runsOn ? held : restore(held);
        }

        if (injection.kind === "die") {
          return Effect.die(new Error(injection.message));
        }

        leftByFailure?.();

        return Effect.fail(injection.error);
      })
    );

  const machineOf = (target: Target): FakeMachine | undefined =>
    machines.get(target.handle);

  const copiesFile = path.join(options.dir, "copies.json");

  const copies = new Map<Handle, FakeCopy>(
    existsSync(copiesFile)
      ? decodeKept(readFileSync(copiesFile, "utf-8")).map(
          ({ handle, of, ...held }) => [
            handle,
            { ...held, of: of ?? undefined },
          ]
        )
      : []
  );

  const remembered = () => {
    mkdirSync(options.dir, { recursive: true });
    writeFileSync(
      copiesFile,
      JSON.stringify(
        [...copies].map(([handle, held]) => ({
          handle,
          ...held,
          of: held.of ?? null,
        }))
      )
    );
  };

  const kept = (ref: Identity): Handle | undefined =>
    machines
      .values()
      .find((held) => held.name === ref.name && held.instance === ref.instance)
      ?.handle;

  const copyRoot = ({ instance }: Identity) =>
    path.join(options.dir, "copies", instance);

  const heldCopy = (copy: Target) => {
    const held = copies.get(copy.handle);

    return held === undefined
      ? path.join(options.dir, "copies", `none-${copy.handle}`)
      : copyRoot(held);
  };

  const keptCopy = (copy: Identity, of: Handle | undefined): Handle => {
    const handle = derivedCopyHandle(copy);

    copies.set(handle, {
      name: copy.name,
      instance: copy.instance,
      of,
    });
    remembered();

    return handle;
  };

  const madeOf = (
    machine: Identity & Sizes,
    root: string,
    state: MachineState = "running"
  ): Made => {
    const handle = minted("mach");

    machines.set(handle, {
      state,
      sizes: sizesOf(machine),
      name: machine.name,
      root,
      instance: machine.instance,
      handle,
      marked: true,
    });

    return { handle, sizes: sizesOf(machine) };
  };

  const leftOf = (machine: Identity & Sizes) => () => {
    madeOf(
      machine,
      path.join(options.dir, "roots", machine.instance),
      "stopped"
    );
  };

  const landed = (machine: Identity & Sizes, image: string) => {
    const root = path.join(options.dir, "roots", machine.instance);

    mkdirSync(path.join(root, "etc"), { recursive: true });
    madeOf(machine, root);
    images.set(machine.name, image);
    record(`landed ${machine.name}`);
  };

  const lost = <A, E, E2>(
    dropping: Dropped,
    work: Effect.Effect<A, E>,
    reread: Effect.Effect<A, E2>
  ): Effect.Effect<A, E | E2> =>
    Effect.suspend(() => {
      if (!dropped.delete(dropping)) {
        return work;
      }

      return Effect.andThen(
        work,
        Effect.andThen(
          Effect.sync(() => {
            record(`lost the answer of ${dropping}`);
          }),
          reread
        )
      );
    });

  const states = (refs: readonly Target[]): Effect.Effect<Observed> =>
    Effect.sync(() => {
      observed.push(refs.map(({ name }) => name));

      return new Map(
        refs.map((machine) => [
          machine.name,
          machineOf(machine)?.state ?? "missing",
        ])
      );
    });

  const observe = (refs: readonly Target[]) =>
    Effect.suspend(() => {
      const names = refs.map(({ name }) => name).toSorted();

      const at = observeHolds.findIndex(
        ({ reading }) =>
          reading === undefined ||
          (reading.length === names.length &&
            reading.every((name, index) => name === names[index]))
      );

      const [held] = at === -1 ? [] : observeHolds.splice(at, 1);

      if (held !== undefined) {
        const pause = Effect.andThen(
          Deferred.succeed(held.entered, undefined),
          Deferred.await(held.until)
        );

        return held.when === "before"
          ? Effect.andThen(pause, states(refs))
          : Effect.tap(states(refs), () => pause);
      }

      const failure = observeFailures.shift();

      if (failure === undefined) {
        return states(refs);
      }

      if (failure === "hang") {
        return Effect.never;
      }

      return failure === "die"
        ? Effect.die(new Error("observe blew up"))
        : Effect.fail(failure);
    });

  const capacity = (held: readonly Held[]) =>
    call(
      "capacity",
      { name: "host" },
      Effect.map(inUse(held, states), ({ running, unread }) =>
        preset.capacity(running, unread, options.ramBudgetMib)
      )
    );

  const copyInto = (from: string, machine: Identity & Sizes) =>
    Effect.uninterruptible(
      Effect.tryPromise({
        try: async () => {
          const root = path.join(options.dir, "roots", machine.instance);

          await access(from);
          await cp(from, root, { recursive: true });

          const memory = path.join(root, "dev", "shm");

          await rm(memory, { recursive: true, force: true });
          await mkdir(memory, { recursive: true });

          return madeOf(machine, root);
        },
        catch: (cause) =>
          new Internal({
            message: `copy into ${machine.name}: ${String(cause)}`,
          }),
      })
    );

  const rootOf = (machine: Target) => {
    const found = machineOf(machine);

    return found === undefined
      ? Effect.fail(new Internal({ message: `no machine ${machine.name}` }))
      : Effect.succeed(found.root);
  };

  const commands = new Map<
    string,
    Set<ChildProcessSpawner.ChildProcessHandle>
  >();

  const endCommands = (machine: Target) =>
    Effect.forEach(
      commands.get(machine.name) ?? [],
      (handle) => Effect.ignore(handle.kill({ killSignal: "SIGKILL" })),
      {
        discard: true,
      }
    );

  const madeAgain = (machine: Identity & Sizes) =>
    Effect.suspend(() => {
      const handle = kept(machine);
      const held = handle === undefined ? undefined : machines.get(handle);

      return held === undefined
        ? Effect.fail(
            new Internal({
              message: `the provider's answer to create ${machine.name} was lost, and nothing it holds tells the outcome`,
            })
          )
        : Effect.succeed<Made>({
            handle: held.handle,
            sizes: {
              cpu: held.sizes.cpu ?? machine.cpu,
              memoryMiB: held.sizes.memoryMiB ?? machine.memoryMiB,
              diskGiB: held.sizes.diskGiB ?? machine.diskGiB,
            },
          });
    });

  const layer = Layer.effect(
    Runtime,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const layerScope = yield* Effect.scope;
      const roots = yield* guestRoots;

      const bin = yield* Effect.sync(() =>
        writeStubs(options.dir, preset.uname)
      );

      const room = Effect.suspend(() =>
        quotaOn
          ? Effect.fail(
              new Capacity({
                message: `the ${traits.runtime} provider's quota is spent`,
              })
            )
          : Effect.void
      );

      const fromImage = (machine: Identity & Sizes, image: string) =>
        uninterruptibleWrite(async () => {
          images.set(machine.name, image);
          const root = path.join(options.dir, "roots", machine.instance);

          furnish(root, bin);

          if (preset.uname === "Darwin") {
            await mkdir(path.join(root, "home", "admin"), { recursive: true });
            await writeFile(path.join(root, "etc", "passwd"), macLogin);
          }

          return madeOf(machine, root);
        });

      const archive = (instance: string) =>
        path.join(path.dirname(options.dir), "archives", instance);

      const shared: SharedCopies = {
        scope: "test",
        probe: ({ instance }) =>
          call(
            "probe",
            { name: instance },
            Effect.tryPromise({
              try: async () => {
                await access(archive(instance));
              },
              catch: () =>
                new TransferFailed({ reason: "access", message: "No archive" }),
            })
          ),
        remove: ({ instance }) =>
          call(
            "retire",
            { name: instance },
            uninterruptibleWrite(async () => {
              await rm(archive(instance), { recursive: true, force: true });
            })
          ),
        publish: Effect.fnUntraced(function* (
          machine,
          { scope, instance },
          progress
        ) {
          const root = yield* rootOf(machine);
          progress({ phase: "upload", done: 1, total: 2 });
          yield* call(
            "upload",
            { name: instance },
            uninterruptibleWrite(async () => {
              await cp(root, archive(instance), { recursive: true });
            })
          );
          progress(undefined);

          return {
            _tag: "verified",
            instance,
            scope,
            format: "fake",
            compatibility: traits.platform,
            bytes: 2,
            sha256: "0".repeat(64),
          } as const;
        }),
        make: Effect.fnUntraced(function* (machine, { instance }, progress) {
          progress({ phase: "download", done: 1, total: 2 });
          yield* call("download", machine, Effect.void);
          progress(undefined);

          return yield* copyInto(archive(instance), machine);
        }),
      };

      const runtime = Runtime.of({
        ...(options.shared === true ? { shared } : {}),
        version: "fake",
        checkSize: options.checkSize ?? (() => undefined),
        admission:
          admit === undefined
            ? undefined
            : {
                admit: (activation: Activation) =>
                  activation.action === "checkClone"
                    ? admit(activation, states, options.ramBudgetMib)
                    : Effect.andThen(
                        Effect.sync(() => activations.push(activation)),
                        call(
                          "admit",
                          activation.machine,
                          admit(activation, states, options.ramBudgetMib)
                        )
                      ),
              },
        traits,
        find: (machine) =>
          Effect.suspend(() => {
            searches.push(machine.name);
            options.onCall?.(`find ${machine.name}`);
            const failure = findFailures.get(machine.name);

            return failure === undefined
              ? Effect.succeed(kept(machine))
              : Effect.fail(failure);
          }),
        derivedCopyHandle,
        checkCopy: (copy) =>
          copies.has(copy.handle)
            ? Effect.void
            : missingCopy(traits.runtime, copy),
        observe,
        capacity,
        make: (machine, origin) => {
          const held = lateMakes.next();

          if (held !== undefined) {
            return Effect.andThen(
              Effect.promise(async () => {
                record(`make ${machine.name}`);
                await held(() => {
                  landed(machine, origin._tag === "image" ? origin.image : "");
                });
              }),
              Effect.fail(
                new Internal({
                  message: `the ${traits.runtime} provider didn't answer the make of ${machine.name}`,
                })
              )
            );
          }

          if (origin._tag === "copy" && !copies.has(origin.copy.handle)) {
            return Effect.fail(missingCopy(traits.runtime, origin.copy));
          }

          const work =
            origin._tag === "image"
              ? fromImage(machine, origin.image)
              : copyInto(heldCopy(origin.copy), machine);

          return call(
            "create",
            machine,
            Effect.andThen(room, lost("make", work, madeAgain(machine))),
            leftOf(machine)
          );
        },
        start: (machine) =>
          call(
            "start",
            machine,
            Effect.suspend(() => {
              const found = machineOf(machine);

              if (found === undefined) {
                return Effect.fail(missing(traits.runtime, machine));
              }

              found.state = "running";

              return Effect.void;
            })
          ),
        stop: (machine) =>
          call(
            "stop",
            machine,
            Effect.andThen(
              endCommands(machine),
              Effect.sync(() => {
                const found = machineOf(machine);

                if (found !== undefined) {
                  roots.stop(found.root);
                  found.state = "stopped";
                }
              })
            )
          ),
        resize: (machine, to) =>
          call(
            "resize",
            machine,
            Effect.suspend(() => {
              const found = machineOf(machine);

              if (found === undefined) {
                return Effect.fail(
                  new Internal({ message: `no machine ${machine.name}` })
                );
              }

              const had = found.sizes;

              const partial = partialResizes.shift();

              if (partial !== undefined) {
                found.sizes = { ...had, memoryMiB: to.memoryMiB };

                return Effect.fail(partial);
              }

              found.sizes = to;

              return Effect.void;
            })
          ),
        sizes: (machine, knownDisk) =>
          call(
            "sizes",
            machine,
            Effect.suspend(() => {
              const found = machineOf(machine);

              if (found === undefined) {
                return Effect.fail(
                  new Internal({ message: `no machine ${machine.name}` })
                );
              }

              return Effect.succeed(
                traits.runtime === "tart" && found.state === "running"
                  ? {
                      ...found.sizes,
                      diskGiB: found.sizes.diskGiB ?? knownDisk,
                    }
                  : found.sizes
              );
            })
          ),
        delete: ({ handle, ...identity }) => {
          if (handle === undefined) {
            return Effect.void;
          }

          const machine = { ...identity, handle };

          return Effect.andThen(
            Effect.sync(() => removals.push(machine.name)),
            call(
              "delete",
              machine,
              lost(
                "delete",
                Effect.andThen(
                  endCommands(machine),
                  uninterruptibleWrite(async () => {
                    const found = machineOf(machine);

                    if (found === undefined) {
                      return;
                    }

                    roots.stop(found.root);
                    machines.delete(found.handle);
                  })
                ),
                Effect.void
              )
            )
          );
        },
        publish: (machine, copy) =>
          call(
            "publish",
            copy,
            Effect.flatMap(rootOf(machine), (root) =>
              uninterruptibleWrite(async () => {
                await cp(root, copyRoot(copy), { recursive: true });

                return keptCopy(copy, machine.handle);
              })
            ),
            () => {
              keptCopy(copy, machine.handle);
            }
          ),
        deleteCopy: (copy) =>
          call(
            "deleteCopy",
            copy,
            uninterruptibleWrite(async () => {
              const root = heldCopy(copy);

              copies.delete(copy.handle);
              remembered();
              await rm(root, { recursive: true, force: true });
            })
          ),
        exec: (machine, command) =>
          call(
            "exec",
            machine,
            Effect.gen(function* () {
              const found = machineOf(machine);

              if (found?.state !== "running" && found?.state !== "unknown") {
                return {
                  output: Stream.empty,
                  exitCode: Effect.succeed(1),
                };
              }

              const { root } = found;
              const [file = "/bin/sh", ...args] = command.argv;

              const spawned = spawner.spawn(
                ChildProcess.make(file, args, {
                  env: {
                    CLANKERBOX_ROOT: roots.short(root),
                    CLANKERBOX_USER: "root",
                    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
                  },
                  extendEnv: true,
                  killSignal: "SIGKILL",
                  stderr: "ignore",
                  stdin: "pipe",
                })
              );

              const handle = yield* (
                preset.cut === "ends"
                  ? spawned
                  : Scope.provide(spawned, layerScope)
              ).pipe(
                Effect.mapError(
                  (error) => new Internal({ message: error.message })
                )
              );

              const input =
                command.argv.at(-2) === "--run"
                  ? withAdmin(root)(command.input)
                  : command.input;

              yield* Effect.forkScoped(Stream.run(input, handle.stdin));

              const running = commands.get(machine.name) ?? new Set();

              commands.set(machine.name, running.add(handle));
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => running.delete(handle))
              );

              return {
                output: Stream.mapError(
                  handle.stdout,
                  (error) => new Internal({ message: error.message })
                ),
                exitCode: Effect.orElseSucceed(handle.exitCode, () => 137),
              };
            })
          ),
      });

      if (!owned) {
        return runtime;
      }

      return yield* rented(runtime, {
        claims: yield* Claims.make(options.dir, "fixed"),
        marked: Effect.sync(() => {
          record("marked machines");

          return machines
            .values()
            .filter(({ marked }) => marked)
            .map((machine): MarkedMachine => ({
              instance: machine.instance,
              handle: machine.handle,
            }))
            .toArray();
        }),
      }).pipe(Effect.provideService(SweepEvery, Duration.millis(100)));
    })
  );

  const byName = new ByName(machines);

  const faults: Faults = {
    drift: (instance) =>
      Effect.sync(() => {
        const found = [...machines.values()].find(
          (machine) => machine.instance === instance
        );

        if (found?.state === "running") {
          found.state = "stopped";
          record(`drift ${found.name}`);
        }
      }),
    landLate: lateMakes.arm,
    quota: (on) =>
      Effect.sync(() => {
        quotaOn = on;
      }),
    dropAnswer: (dropping) =>
      Effect.sync(() => {
        dropped.add(dropping);
      }),
  };

  return {
    layer,
    faults,
    calls,
    activations,
    observed,
    root: (name: string) => byName.get(name)?.root,
    images,
    machines: byName,
    hold: (machine: Omit<FakeMachine, "marked" | "sizes">) => {
      machines.set(machine.handle, {
        ...machine,
        marked: true,
        sizes: { cpu: 1, memoryMiB: 1024, diskGiB: 10 },
      });
    },
    unmarked: Effect.sync(() => {
      const handle = minted("mach");
      const instance = randomUUID().replaceAll("-", "");

      machines.set(handle, {
        state: "running",
        sizes: { cpu: 1, memoryMiB: 1024, diskGiB: 10 },
        name: instance,
        root: path.join(options.dir, "roots", instance),
        instance,
        handle,
        marked: false,
      });
      copies.set(minted("copy"), {
        name: instance,
        instance,
        of: owned ? handle : undefined,
      });
      remembered();

      return Effect.sync(() => machines.has(handle));
    }),
    lose: (copy: Handle) =>
      Effect.promise(async () => {
        const held = copies.get(copy);

        copies.delete(copy);
        remembered();

        if (held !== undefined) {
          await rm(copyRoot(held), { recursive: true, force: true });
        }
      }),
    resizedTo: (name: string, sizing: Sizing) => {
      const found = byName.get(name);

      if (found !== undefined) {
        found.sizes = sizing;
      }
    },
    searches,
    removals,
    failNext: <O extends Operation>(operation: O, error: FailureOf<O>) => {
      inject(operation, { kind: "fail", error });
    },
    dieNext: (operation: Operation, message: string) => {
      inject(operation, { kind: "die", message });
    },
    giveOnlyRamThenFailNextResize: (error: RuntimeError) => {
      partialResizes.push(error);
    },
    failFind: (name: string, error: RuntimeError) => {
      findFailures.set(name, error);
    },
    mendFind: (name: string) => {
      findFailures.delete(name);
    },
    failNextObserve: (error: RuntimeError) => {
      observeFailures.push(error);
    },
    hangNextObserve: () => {
      observeFailures.push("hang");
    },
    dieNextObserve: () => {
      observeFailures.push("die");
    },
    holdNextObserve: (
      reading?: readonly string[],
      when: "before" | "after" = "after"
    ) => {
      const until = Deferred.makeUnsafe<undefined>();
      const entered = Deferred.makeUnsafe<undefined>();

      observeHolds.push({ entered, until, when, reading: reading?.toSorted() });

      return {
        release: Deferred.succeed(until, undefined),
        entered: Deferred.await(entered),
      };
    },
    holdNext: <O extends Operation>(
      operation: O,
      hold?: { readonly runsOn?: boolean; readonly fails?: FailureOf<O> }
    ) => {
      const until = Deferred.makeUnsafe<undefined>();
      const entered = Deferred.makeUnsafe<undefined>();

      inject(operation, {
        kind: "hold",
        entered,
        until,
        runsOn: hold?.runsOn ?? false,
        fails: hold?.fails,
      });

      return {
        release: Deferred.succeed(until, undefined),
        entered: Deferred.await(entered),
      };
    },
  };
};

export type FakeRuntime = ReturnType<typeof fakeRuntime>;
