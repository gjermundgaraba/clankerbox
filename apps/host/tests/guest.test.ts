import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import {
  chmod,
  mkdir,
  outputOf,
  read as readFile,
  readBytes,
  readDirectory,
  remove,
  scratch,
  stat,
  symlink,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { operatorKey } from "@gjermundgaraba/clankerbox-sdk/testing/keys";
import { Deferred, Effect, Exit, Fiber, Logger, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import { connected } from "../src/connection.ts";
import { runCommand } from "../src/exec.ts";
import {
  addMissingKeys,
  hostKeyIn,
  identityScript,
  leave,
  newIdentity,
  prepare as prepareGuest,
  prepareBase,
  rotate,
  rotateScript,
  startScript,
  runSetup,
} from "../src/guest.ts";
import { furnish, writeStubs } from "./fake-runtime.ts";
import { based, enrolled, freshOn, waitFor } from "./support.ts";

const seedOf = () => globalThis.crypto.getRandomValues(new Uint8Array(64));

const guestFiles = (uname = "Linux") =>
  Effect.gen(function* () {
    const dir = yield* scratch;
    const root = path.join(dir, "root");

    const bin = writeStubs(dir, uname);

    yield* mkdir(path.join(root, "dev"));
    furnish(root, bin);

    return { root, bin };
  });

const prepare = (
  where: { readonly root: string; readonly bin: string },
  instance: string,
  seed: Uint8Array = seedOf()
) =>
  Effect.map(
    outputOf(
      "/bin/sh",
      [
        "-c",
        `${identityScript}\n${rotateScript}\nset -- machine\n${startScript}`,
        "prepare",
        instance,
        "dev",
      ],
      {
        env: { CLANKERBOX_ROOT: where.root, PATH: "/nowhere" },
        extendEnv: true,
        input: seed,
      }
    ),
    ({ code, stdout, stderr }) => ({ code, output: `${stdout}${stderr}` })
  );

const read = (root: string, file: string) => readFile(path.join(root, file));

const calls = (root: string) =>
  Effect.map(
    Effect.orElseSucceed(read(root, "calls"), () => ""),
    (text) => text.split("\n").filter((line) => line !== "")
  );

const hook = (root: string, name: string, body: string) =>
  Effect.gen(function* () {
    const file = path.join(root, "etc", "clankerbox", name);

    yield* mkdir(path.join(root, "etc", "clankerbox"));
    yield* write(file, `#!/bin/sh\n${body}\n`);
    yield* chmod(file, 0o755);
  });

const withHostKeys = (root: string) =>
  Effect.gen(function* () {
    yield* mkdir(path.join(root, "etc", "ssh"));
    yield* write(
      path.join(root, "etc", "ssh", "ssh_host_ed25519_key"),
      "old private\n"
    );
    yield* write(
      path.join(root, "etc", "ssh", "ssh_host_ed25519_key.pub"),
      "ssh-ed25519 AAAAold root@old\n"
    );
  });

const isMissing = (file: string) =>
  Effect.map(Effect.exit(stat(file)), Exit.isFailure);

const listener = (root: string, comm: string) =>
  Effect.gen(function* () {
    const marker = path.join(root, "listener");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const child = yield* spawner.spawn(
      ChildProcess.make(
        "/bin/sh",
        [
          "-c",
          [
            `trap 'echo hup >>"${marker}"' HUP`,
            `trap 'echo usr1 >>"${marker}"' USR1`,
            `echo ready >>"${marker}"`,
            "while :; do sleep 0.05; done",
          ].join("\n"),
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          killSignal: "SIGKILL",
        }
      )
    );

    const pid = String(child.pid);

    yield* mkdir(path.join(root, "run"));
    yield* mkdir(path.join(root, "proc", pid));
    yield* write(path.join(root, "run", "sshd.pid"), `${pid}\n`);
    yield* write(path.join(root, "proc", pid, "comm"), `${comm}\n`);
    yield* waitFor(marker, "ready");

    return {
      hup: waitFor(marker, "hup"),
      settled: Effect.gen(function* () {
        yield* Effect.sync(() => process.kill(child.pid, "SIGUSR1"));

        return yield* waitFor(marker, "usr1");
      }),
    };
  });

const preparedForSetup = Effect.tap(based, ({ guest, machine }) =>
  prepareBase(guest, machine)
);

const numbered = (count: number) =>
  Array.from({ length: count }, (_, line) => `echo line ${line}`).join("\n");

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a setup that exits non-zero reports just its exit code, and leaves no copy of it",
    () =>
      Effect.gen(function* () {
        const { guest, machine, fake } = yield* preparedForSetup;
        const secret = "token-4f1e9a";

        const script = [
          "#!/bin/sh",
          `export TOKEN=${secret}`,
          numbered(30),
          'echo "$0" > "$CLANKERBOX_ROOT/held-at"',
          'echo "$TOKEN"',
          "echo broke >&2",
          "exit 3",
        ].join("\n");

        const error = yield* Effect.flip(
          runSetup(guest, machine, { script, timeoutSeconds: 30 }, undefined)
        );

        const copy = (yield* readFile(
          path.join(fake.root(machine.name) ?? "", "held-at")
        )).trim();

        expect(error).toMatchObject({
          _tag: "ScriptFailed",
          script: "setup",
          message: "setup exited 3",
        });
        expect(JSON.stringify(error)).not.toContain(secret);
        expect(copy).toContain("clankerbox-setup");
        expect(yield* isMissing(copy)).toBe(true);

        const ok = yield* Effect.exit(
          runSetup(guest, machine, { script: "#!/bin/sh\ntrue\n" }, undefined)
        );

        expect(Exit.isSuccess(ok)).toBe(true);
      })
  );

  it.effect(
    "on linux a setup script is held only under /dev/shm while it runs, and nowhere once it ends",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine } = yield* preparedForSetup;
        const root = fake.root(machine.name) ?? "";
        const secret = "token-7c2d5b";

        yield* runSetup(
          guest,
          machine,
          {
            script: [
              "#!/bin/sh",
              `: ${secret}`,
              `grep -rlF "${secret.slice(0, 6)}""${secret.slice(6)}" "$CLANKERBOX_ROOT" >"$CLANKERBOX_ROOT/holding" || true`,
              'echo "$0" >"$CLANKERBOX_ROOT/held-at"',
            ].join("\n"),
          },
          undefined
        );

        const heldAt = (yield* readFile(path.join(root, "held-at"))).trim();

        expect(path.dirname(heldAt)).toBe(path.join(root, "dev", "shm"));
        expect(yield* readFile(path.join(root, "holding"))).toBe(`${heldAt}\n`);
        expect((yield* outputOf("grep", ["-rlF", secret, root])).stdout).toBe(
          ""
        );
        expect(yield* isMissing(heldAt)).toBe(true);
      })
  );

  it.effect(
    "a setup needs no exec bit: its #! interpreter runs it with the rest of that line as one argument, and sh runs one without",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine } = yield* preparedForSetup;
        const root = fake.root(machine.name) ?? "";
        const interpreter = path.join(root, "interpret");

        yield* write(
          interpreter,
          '#!/bin/sh\nprintf "%s|" "$@" >"$CLANKERBOX_ROOT/interpreted"\nexec /bin/sh "$2"\n'
        );
        yield* chmod(interpreter, 0o755);
        yield* runSetup(
          guest,
          machine,
          {
            script: `#!${interpreter}  -e  two words \nif [ -x "$0" ]; then echo executable; else echo plain; fi >"$CLANKERBOX_ROOT/mode"\n`,
          },
          undefined
        );

        const [argument, script, rest] = (yield* readFile(
          path.join(root, "interpreted")
        )).split("|");

        expect(argument).toBe("-e  two words");
        expect(path.dirname(script ?? "")).toBe(path.join(root, "dev", "shm"));
        expect(rest).toBe("");
        expect(yield* readFile(path.join(root, "mode"))).toBe("plain\n");

        yield* runSetup(
          guest,
          machine,
          { script: 'echo "$0" >"$CLANKERBOX_ROOT/unshebanged"\n' },
          undefined
        );

        expect(
          path.dirname((yield* readFile(path.join(root, "unshebanged"))).trim())
        ).toBe(path.join(root, "dev", "shm"));
      })
  );

  for (const dispatched of [false, true]) {
    it.effect(
      dispatched
        ? "cancelling a setup as its payload leaves ends the command and removes its script"
        : "a setup deadline during verification leaves the guest untouched and reports it not ready",
      () =>
        Effect.gen(function* () {
          const { runtime, fake, machine } = yield* based;
          const root = fake.root(machine.name) ?? "";
          const held = path.join(root, "dev/shm/clankerbox-setup.test");
          const blocked = yield* Deferred.make<undefined>();
          const script = "echo setup-payload";

          const stalled = connected({
            ...runtime,
            exec: (target, command) =>
              runtime.exec(target, {
                ...command,
                input: Stream.tap(command.input, (bytes) =>
                  new TextDecoder().decode(bytes).includes(script) ===
                  dispatched
                    ? Effect.flatMap(
                        Deferred.succeed(blocked, undefined),
                        (first) => (first ? Effect.never : Effect.void)
                      )
                    : Effect.void
                ),
              }),
          });

          yield* write(held, "held");

          const setup = yield* Effect.forkChild(
            runSetup(
              stalled,
              machine,
              { script, timeoutSeconds: 1 },
              undefined
            ).pipe(Effect.flip)
          );

          yield* Deferred.await(blocked);

          if (dispatched) {
            yield* Fiber.interrupt(setup);
          } else {
            expect(yield* Fiber.join(setup)).toMatchObject({
              _tag: "GuestUnavailable",
              reason: "not-ready",
            });
          }

          expect(yield* isMissing(held)).toBe(dispatched);
          expect(
            yield* isMissing(path.join(root, "var/run/clankerbox-ended"))
          ).toBe(!dispatched);
        })
    );
  }

  for (const kernel of ["Linux", "Darwin"]) {
    it.effect(
      `on a ${kernel} guest a setup cut short, or past its timeout, leaves no copy of its script`,
      () =>
        Effect.gen(function* () {
          const { guest, fake, machine, bin } = yield* preparedForSetup;
          const root = fake.root(machine.name) ?? "";
          const heldAt = path.join(root, "held-at");

          yield* write(path.join(bin, "uname"), `#!/bin/sh\necho ${kernel}\n`);
          yield* chmod(path.join(bin, "uname"), 0o755);

          const shebang =
            kernel === "Linux" ? "#!/bin/sh -e" : "#!/bin/sh -e -u";

          const script = `${shebang}\necho "$0" >"$CLANKERBOX_ROOT/held-at"\nsleep 30\n`;

          const cut = yield* Effect.forkChild(
            runSetup(guest, machine, { script, timeoutSeconds: 60 }, undefined)
          );

          const cutAt = (yield* waitFor(heldAt, "\n")).trim();

          expect(cutAt.startsWith(root)).toBe(kernel === "Linux");

          yield* Fiber.interrupt(cut);

          const cutLeft =
            kernel === "Linux"
              ? yield* isMissing(cutAt)
              : cutAt === "/dev/fd/3";

          yield* remove(heldAt).pipe(Effect.ignore);

          const late = yield* Effect.flip(
            runSetup(guest, machine, { script, timeoutSeconds: 1 }, undefined)
          );

          const lateAt = (yield* readFile(heldAt)).trim();

          expect(cutLeft).toBe(true);
          expect(late.message).toContain("ran past its 1s timeout");
          expect(
            kernel === "Linux"
              ? yield* isMissing(lateAt)
              : lateAt === "/dev/fd/3"
          ).toBe(true);
        })
    );
  }

  it.effect(
    "a setup past its timeout that can't then be ended or its script removed answers that it may still run, and logs both failures",
    () => {
      const logged: unknown[] = [];

      return Effect.gen(function* () {
        const { guest, fake, machine } = yield* preparedForSetup;
        const root = fake.root(machine.name) ?? "";
        const heldAt = path.join(root, "held-at");

        const late = yield* Effect.forkChild(
          Effect.flip(
            runSetup(
              guest,
              machine,
              {
                script: `#!/bin/sh\necho "$0" >"$CLANKERBOX_ROOT/held-at"\nsleep 30\n`,
                timeoutSeconds: 1,
              },
              undefined
            )
          )
        );

        yield* waitFor(heldAt, "\n");
        fake.failNext("exec", new Internal({ message: "the guest went away" }));
        fake.failNext("exec", new Internal({ message: "the guest went away" }));

        const error = yield* Fiber.join(late);

        expect(error._tag).toBe("ScriptFailed");
        expect(error.message).toContain(
          "setup ran past its 1s timeout and couldn't then be ended, so it may still run in the guest"
        );
        expect(logged.flat()).toStrictEqual([
          "couldn't end in dev the command of an exec past its 1s limit, which may still run there",
          "couldn't remove dev's setup script after its setup ended early",
        ]);
      }).pipe(
        Effect.provide(
          Logger.layer([Logger.make(({ message }) => logged.push(message))])
        )
      );
    }
  );

  it.effect(
    "on a macOS guest a setup's #! line gives its interpreter each word after it, as that kernel does",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine, bin } = yield* preparedForSetup;
        const root = fake.root(machine.name) ?? "";
        const interpreter = path.join(root, "interpret");

        yield* write(path.join(bin, "uname"), "#!/bin/sh\necho Darwin\n");
        yield* chmod(path.join(bin, "uname"), 0o755);
        yield* write(
          interpreter,
          '#!/bin/sh\nprintf "%s|" "$@" >"$CLANKERBOX_ROOT/interpreted"\n'
        );
        yield* chmod(interpreter, 0o755);
        yield* runSetup(
          guest,
          machine,
          { script: `#!${interpreter}  -e  -u * \ntrue\n` },
          undefined
        );

        const [first, second, third, script] = (yield* readFile(
          path.join(root, "interpreted")
        )).split("|");

        yield* runSetup(
          guest,
          machine,
          { script: '#!/bin/sh -e -u\necho "$0" >"$CLANKERBOX_ROOT/ran"\n' },
          undefined
        );

        expect([first, second, third]).toStrictEqual(["-e", "-u", "*"]);
        expect(path.dirname(script ?? "")).toBe("/dev/fd");
        expect(
          path.dirname((yield* readFile(path.join(root, "ran"))).trim())
        ).toBe("/dev/fd");
      })
  );

  it.effect(
    "every guest call runs the one launcher, so none shows in its arguments a value it was given",
    () =>
      Effect.gen(function* () {
        const { runtime, machine } = yield* based;
        const argvs: Array<readonly string[]> = [];
        const given = ["admin", "env-value-5be1", "argv-word-91c3"];
        const keyBody = operatorKey.split(" ")[1] ?? operatorKey;

        const recording = connected({
          ...runtime,
          exec: (target, command) => {
            argvs.push(command.argv);

            return runtime.exec(target, command);
          },
        });

        yield* prepareBase(recording, machine);
        yield* runSetup(
          recording,
          machine,
          { script: "#!/bin/sh\ntrue\n" },
          `\n${operatorKey}\n\n`
        );
        yield* runSetup(
          recording,
          machine,
          { script: "#!/bin/sh\ntrue\n" },
          undefined
        );
        yield* addMissingKeys(recording, machine, `${operatorKey}\n\n`);
        yield* rotate(recording, machine);
        yield* newIdentity(recording, machine);
        yield* prepareGuest(recording, machine);
        yield* leave(recording, machine, "stop", 10);
        yield* runCommand(recording, {
          machine,
          user: "admin",
          argv: ["/bin/echo", "argv-word-91c3", ""],
          env: { TOKEN: "env-value-5be1" },
        });

        const shown = argvs.flatMap((argv) =>
          [...given, keyBody].filter((value) =>
            argv.some((argument) => argument.includes(value))
          )
        );

        expect(argvs).toHaveLength(9);
        expect(shown).toStrictEqual([]);
        expect(
          new Set(argvs.map((argv) => argv.slice(0, -1).join("\0"))).size
        ).toBe(1);
        expect(
          new Set(
            argvs.map(
              (argv) =>
                /^CLANKERBOX_EXEC=[0-9a-f]{32}$/u.exec(argv.at(-1) ?? "")?.[0]
            )
          )
        ).toStrictEqual(new Set(argvs.map((argv) => argv.at(-1))));
      })
  );

  it.effect(
    "a prepared base has the login user with passwordless sudo and sshd refusing root, however often it is prepared",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine } = yield* based;
        const root = fake.root(machine.name) ?? "";

        yield* prepareBase(guest, machine);

        const once = yield* Effect.all([
          readFile(path.join(root, "etc/passwd")),
          readFile(path.join(root, "etc/sudoers.d/clankerbox")),
          readFile(path.join(root, "etc/ssh/sshd_config.d/10-clankerbox.conf")),
        ]);

        yield* prepareBase(guest, machine);

        expect(
          yield* Effect.all([
            readFile(path.join(root, "etc/passwd")),
            readFile(path.join(root, "etc/sudoers.d/clankerbox")),
            readFile(
              path.join(root, "etc/ssh/sshd_config.d/10-clankerbox.conf")
            ),
          ])
        ).toStrictEqual(once);
        expect(once).toStrictEqual([
          "admin:x:1000:1000::/home/admin:/bin/sh\n",
          "admin ALL=(ALL) NOPASSWD: ALL\n",
          "PermitRootLogin no\n",
        ]);
      })
  );

  it.effect(
    "a linux base without apt-get is refused, naming what clankerbox prepares",
    () =>
      Effect.gen(function* () {
        const { guest, bin, machine } = yield* based;

        yield* remove(path.join(bin, "apt-get"));

        const error = yield* Effect.flip(prepareBase(guest, machine));

        expect(error).toMatchObject({
          _tag: "ScriptFailed",
          script: "preparation",
        });
        expect(error.message).toContain("Debian or Ubuntu");
      })
  );

  it.effect(
    "a setup runs as the login user, in its home, with the step's keys already installed",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine } = yield* based;
        const root = fake.root(machine.name) ?? "";

        yield* prepareBase(guest, machine);
        yield* runSetup(
          guest,
          machine,
          {
            script: [
              "#!/bin/sh",
              'pwd >"$CLANKERBOX_ROOT/setup-cwd"',
              'cp "$HOME/.ssh/authorized_keys" "$CLANKERBOX_ROOT/keys-seen"',
            ].join("\n"),
          },
          operatorKey
        );

        expect(yield* readFile(path.join(root, "setup-cwd"))).toBe(
          `${path.join(root, "home/admin")}\n`
        );
        expect(yield* readFile(path.join(root, "keys-seen"))).toBe(
          `\n${operatorKey}\n`
        );
      })
  );

  it.effect(
    "a setup that runs past its timeout is cut off, without returning any output",
    () =>
      Effect.gen(function* () {
        const { guest, machine } = yield* preparedForSetup;

        const error = yield* Effect.flip(
          runSetup(
            guest,
            machine,
            {
              script: "#!/bin/sh\necho started\nsleep 30\n",
              timeoutSeconds: 1,
            },
            undefined
          )
        );

        expect(error).toMatchObject({ _tag: "ScriptFailed", script: "setup" });
        expect(error.message).toBe("setup ran past its 1s timeout");
      })
  );

  it.effect(
    "a new instance reseeds, writes the machine ID and the instance, and runs start",
    () =>
      Effect.gen(function* () {
        const where = yield* guestFiles();
        const seed = seedOf();

        yield* hook(
          where.root,
          "start",
          `cat "$CLANKERBOX_ROOT/var/lib/clankerbox/machine-id" >"$CLANKERBOX_ROOT/started"`
        );

        const { code, output } = yield* prepare(where, "aaaa1111", seed);

        expect(code, output).toBe(0);
        expect([
          ...(yield* readBytes(path.join(where.root, "dev", "random"))),
        ]).toStrictEqual([...seed]);
        expect(yield* calls(where.root)).toStrictEqual([
          `perl ${where.root}/dev/urandom`,
        ]);
        expect(yield* read(where.root, "var/lib/clankerbox/machine-id")).toBe(
          "dev\n"
        );
        expect(yield* read(where.root, "var/lib/clankerbox/instance")).toBe(
          "aaaa1111\n"
        );
        expect(yield* read(where.root, "started")).toBe("dev\n");
        expect(hostKeyIn(output)).toBeUndefined();
      })
  );

  it.effect("on Linux without perl, preparation says it needs perl", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();

      yield* remove(path.join(where.bin, "perl"));
      yield* remove(path.join(where.root, "usr", "bin"));
      yield* remove(path.join(where.root, "bin"));
      yield* symlink("/bin/cat", path.join(where.bin, "cat"));

      const { code, stderr } = yield* outputOf(
        "/bin/sh",
        ["-c", rotateScript],
        {
          env: { CLANKERBOX_ROOT: where.root, PATH: "/nowhere" },
          extendEnv: true,
          input: seedOf(),
        }
      );

      expect(code).toBe(1);
      expect(stderr).toContain("preparation needs perl");
    })
  );

  it.effect("on macOS the seed write is the whole reseed", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles("Darwin");
      const { code, output } = yield* prepare(where, "aaaa1111");

      expect(code, output).toBe(0);
      expect((yield* stat(path.join(where.root, "dev", "random"))).size).toBe(
        64n
      );
      expect(yield* calls(where.root)).toStrictEqual([]);
    })
  );

  it.effect(
    "host keys are re-minted after the reseed, and the new public key is printed last",
    () =>
      Effect.gen(function* () {
        const where = yield* guestFiles();

        yield* withHostKeys(where.root);

        const { code, output } = yield* prepare(where, "aaaa1111");
        const printed = hostKeyIn(output);

        expect(code, output).toBe(0);
        expect(yield* calls(where.root)).toStrictEqual([
          `perl ${where.root}/dev/urandom`,
          `ssh-keygen -q -t ed25519 -N  -f ${where.root}/etc/ssh/ssh_host_ed25519_key`,
        ]);
        expect(printed).toMatch(/^ssh-ed25519 AAAA[0-9a-f]+$/u);
        expect(`${printed} root@stub\n`).toBe(
          yield* read(where.root, "etc/ssh/ssh_host_ed25519_key.pub")
        );
      })
  );

  it.effect("a new identity leaves one new Ed25519 host key and no other", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();
      const ssh = path.join(where.root, "etc", "ssh");

      yield* remove(path.join(where.bin, "ssh-keygen"));
      yield* symlink(
        "/usr/bin/ssh-keygen",
        path.join(where.root, "usr", "bin", "ssh-keygen")
      );
      yield* mkdir(ssh);

      for (const type of ["rsa", "ecdsa", "ed25519"]) {
        yield* write(path.join(ssh, `ssh_host_${type}_key`), "old private\n");
        yield* write(
          path.join(ssh, `ssh_host_${type}_key.pub`),
          `ssh-${type} AAAAold root@old\n`
        );
      }

      yield* write(path.join(ssh, "ssh_host_rsa_key-cert.pub"), "old cert\n");
      yield* write(path.join(ssh, "sshd_config"), "Port 22\n");

      const { code, output } = yield* prepare(where, "aaaa1111");

      const derived = yield* outputOf("/usr/bin/ssh-keygen", [
        "-y",
        "-f",
        path.join(ssh, "ssh_host_ed25519_key"),
      ]);

      expect(code, output).toBe(0);
      expect([...(yield* readDirectory(ssh))].toSorted()).toStrictEqual([
        "ssh_host_ed25519_key",
        "ssh_host_ed25519_key.pub",
        "sshd_config",
      ]);
      expect(hostKeyIn(output)).toMatch(/^ssh-ed25519 /u);
      expect(derived.stdout.split(" ").slice(0, 2).join(" ")).toBe(
        hostKeyIn(output)
      );
    })
  );

  it.effect(
    "rotation changes the seed and keys, and subsequent starts reuse them",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine } = yield* based;
        const root = fake.root(machine.name) ?? "";

        yield* withHostKeys(root);
        yield* hook(root, "start", `echo start >>"$CLANKERBOX_ROOT/starts"`);
        yield* rotate(guest, machine);

        const first = yield* prepareGuest(guest, machine);
        const second = yield* prepareGuest(guest, machine);

        expect(yield* read(root, "dev/random")).toMatch(/^[0-9a-f]{128}$/u);
        expect(yield* read(root, "starts")).toBe("start\nstart\n");
        expect(first).toMatch(/^ssh-ed25519 AAAA[0-9a-f]+$/u);
        expect(second).toBe(first);
      })
  );

  it.effect("another instance under a reused name re-mints again", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();

      yield* withHostKeys(where.root);

      const first = yield* prepare(where, "aaaa1111");
      const second = yield* prepare(where, "bbbb2222");

      expect(second.code, second.output).toBe(0);
      expect(hostKeyIn(second.output)).not.toBe(hostKeyIn(first.output));
      expect(yield* read(where.root, "var/lib/clankerbox/instance")).toBe(
        "bbbb2222\n"
      );
    })
  );

  it.effect(
    "new-identity sees both enrolled IDs; its failure fails preparation and keeps the delete hook from running",
    () =>
      Effect.gen(function* () {
        const { runtime, machine, fake } = yield* freshOn("smolvm");
        const root = fake.root(machine.name) ?? "";

        yield* withHostKeys(root);
        yield* hook(
          root,
          "new-identity",
          `cd "$CLANKERBOX_ROOT/var/lib/clankerbox" && cat machine-id instance; exit 4`
        );

        yield* hook(root, "delete", "exit 17");

        const guest = yield* enrolled(runtime, machine);

        expect(yield* isMissing(path.join(root, "dev/random"))).toBe(true);
        expect(yield* read(root, "etc/ssh/ssh_host_ed25519_key")).toBe(
          "old private\n"
        );

        const error = yield* Effect.flip(newIdentity(guest, machine));

        expect(error).toMatchObject({
          _tag: "ScriptFailed",
          script: "preparation",
        });
        expect(error.message).toContain(`${machine.name}\n${machine.instance}`);
        expect((yield* leave(guest, machine, "delete", 10)).exitCode).toBe(0);
      })
  );

  it.effect("a failing start fails preparation with its output", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();

      yield* hook(where.root, "start", `echo "sshd wouldn't start"; exit 2`);

      const { code, output } = yield* prepare(where, "aaaa1111");

      expect(code).toBe(2);
      expect(output).toContain("sshd wouldn't start");
    })
  );

  it.effect(
    "a running sshd gets SIGHUP after the re-mint, so it serves the new key",
    () =>
      Effect.gen(function* () {
        const where = yield* guestFiles();

        yield* withHostKeys(where.root);

        const sshd = yield* listener(where.root, "sshd");
        const { code, output } = yield* prepare(where, "aaaa1111");

        expect(code, output).toBe(0);
        yield* sshd.hup;
      })
  );

  it.effect("a stale sshd.pid naming another process is left alone", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();
      const other = yield* listener(where.root, "sleep");
      const { code, output } = yield* prepare(where, "aaaa1111");

      expect(code, output).toBe(0);
      expect(yield* other.settled).not.toContain("hup");
    })
  );

  it("hostKeyIn takes the last marker line and refuses anything that isn't a key", () => {
    expect(
      hostKeyIn(
        "clankerbox-host-key: ssh-rsa AAAAold\nlog\nclankerbox-host-key: ssh-ed25519 AAAAnew=\n"
      )
    ).toBe("ssh-ed25519 AAAAnew=");
    expect(hostKeyIn("clankerbox-host-key: not a key\n")).toBeUndefined();
    expect(hostKeyIn("no key here\n")).toBeUndefined();
  });
});
