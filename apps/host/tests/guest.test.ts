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
import { Effect, Exit, Fiber, Logger } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import { runCommand } from "../src/exec.ts";
import {
  addMissingKeys,
  hostKeyIn,
  identify,
  identityScript,
  leave,
  prepare as prepareGuest,
  prepareBase,
  startScript,
  runSetup,
} from "../src/guest.ts";
import { Runtime } from "../src/runtime.ts";
import { furnish, writeStubs } from "./fake-runtime.ts";
import { based, waitFor } from "./support.ts";

const seedOf = () => globalThis.crypto.getRandomValues(new Uint8Array(64));

const guest = (uname = "Linux") =>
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
        `${identityScript}\n${startScript}`,
        "prepare",
        instance,
        "dev",
        "ownPerMachine",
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

const preparedForSetup = Effect.tap(based, ({ runtime, machine }) =>
  prepareBase(runtime, machine)
);

const numbered = (count: number) =>
  Array.from({ length: count }, (_, line) => `echo line ${line}`).join("\n");

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a setup that exits non-zero fails with its output's tail, never its text, and leaves no copy of it",
    () =>
      Effect.gen(function* () {
        const { runtime, machine } = yield* preparedForSetup;
        const secret = "token-4f1e9a";

        const script = [
          "#!/bin/sh",
          `export TOKEN=${secret}`,
          numbered(30),
          'echo "kept at $0"',
          "echo broke >&2",
          "exit 3",
        ].join("\n");

        const error = yield* Effect.flip(
          runSetup(runtime, machine, { script, timeoutSeconds: 30 }, undefined)
        );

        const copy =
          /kept at (?<path>\S+)/u.exec(error.message)?.groups?.["path"] ?? "";

        expect(error).toMatchObject({ _tag: "ScriptFailed", script: "setup" });
        expect(error.message).toMatch(/^setup exited 3; its last output:\n/u);
        expect(error.message).toMatch(/line 29\nkept at \S+\nbroke$/u);
        expect(error.message).not.toContain("line 9\n");
        expect(error.message).not.toContain(secret);
        expect(copy).toContain("clankerbox-setup");
        expect(yield* isMissing(copy)).toBe(true);

        const ok = yield* Effect.exit(
          runSetup(runtime, machine, { script: "#!/bin/sh\ntrue\n" }, undefined)
        );

        expect(Exit.isSuccess(ok)).toBe(true);
      })
  );

  it.effect(
    "on linux a setup script is held only under /dev/shm while it runs, and nowhere once it ends",
    () =>
      Effect.gen(function* () {
        const { runtime, fake, machine } = yield* preparedForSetup;
        const root = fake.root(machine.name) ?? "";
        const secret = "token-7c2d5b";

        yield* runSetup(
          runtime,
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
        const { runtime, fake, machine } = yield* preparedForSetup;
        const root = fake.root(machine.name) ?? "";
        const interpreter = path.join(root, "interpret");

        yield* write(
          interpreter,
          '#!/bin/sh\nprintf "%s|" "$@" >"$CLANKERBOX_ROOT/interpreted"\nexec /bin/sh "$2"\n'
        );
        yield* chmod(interpreter, 0o755);
        yield* runSetup(
          runtime,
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
          runtime,
          machine,
          { script: 'echo "$0" >"$CLANKERBOX_ROOT/unshebanged"\n' },
          undefined
        );

        expect(
          path.dirname((yield* readFile(path.join(root, "unshebanged"))).trim())
        ).toBe(path.join(root, "dev", "shm"));
      })
  );

  for (const kernel of ["Linux", "Darwin"]) {
    it.effect(
      `on a ${kernel} guest a setup cut short, or past its timeout, leaves no copy of its script`,
      () =>
        Effect.gen(function* () {
          const { runtime, fake, machine, bin } = yield* preparedForSetup;
          const root = fake.root(machine.name) ?? "";
          const heldAt = path.join(root, "held-at");

          yield* write(path.join(bin, "uname"), `#!/bin/sh\necho ${kernel}\n`);
          yield* chmod(path.join(bin, "uname"), 0o755);

          const shebang =
            kernel === "Linux" ? "#!/bin/sh -e" : "#!/bin/sh -e -u";

          const script = `${shebang}\necho "$0" >"$CLANKERBOX_ROOT/held-at"\nsleep 30\n`;

          const cut = yield* Effect.forkChild(
            runSetup(
              runtime,
              machine,
              { script, timeoutSeconds: 60 },
              undefined
            )
          );

          const cutAt = (yield* waitFor(heldAt, "\n")).trim();

          expect(cutAt.startsWith(root)).toBe(true);

          yield* Fiber.interrupt(cut);

          const cutLeft = yield* isMissing(cutAt);

          yield* remove(heldAt).pipe(Effect.ignore);

          const late = yield* Effect.flip(
            runSetup(runtime, machine, { script, timeoutSeconds: 1 }, undefined)
          );

          const lateAt = (yield* readFile(heldAt)).trim();

          expect(cutLeft).toBe(true);
          expect(late.message).toContain("ran past its 1s timeout");
          expect(yield* isMissing(lateAt)).toBe(true);
        })
    );
  }

  it.effect(
    "a setup past its timeout that can't then be ended or its script removed answers that it may still run, and logs both failures",
    () => {
      const logged: unknown[] = [];

      return Effect.gen(function* () {
        const { runtime, fake, machine } = yield* preparedForSetup;
        const root = fake.root(machine.name) ?? "";
        const heldAt = path.join(root, "held-at");

        const late = yield* Effect.forkChild(
          Effect.flip(
            runSetup(
              runtime,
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
          "setup ran past its 1s timeout and couldn't then be ended, so it may still run in the guest: the guest went away"
        );
        expect(logged.flat()).toStrictEqual([
          "couldn't end in dev the command of an exec past its 1s limit, which may still run there: the guest went away",
          "couldn't remove dev's setup script after its setup ended early: the guest went away",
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
        const { runtime, fake, machine, bin } = yield* preparedForSetup;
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
          runtime,
          machine,
          { script: `#!${interpreter}  -e  -u * \ntrue\n` },
          undefined
        );

        const [first, second, third, script] = (yield* readFile(
          path.join(root, "interpreted")
        )).split("|");

        yield* runSetup(
          runtime,
          machine,
          { script: '#!/bin/sh -e -u\necho "$0" >"$CLANKERBOX_ROOT/ran"\n' },
          undefined
        );

        expect([first, second, third]).toStrictEqual(["-e", "-u", "*"]);
        expect(path.dirname(script ?? "")).toBe(path.join(root, "var", "tmp"));
        expect(
          path.dirname((yield* readFile(path.join(root, "ran"))).trim())
        ).toBe(path.join(root, "var", "tmp"));
      })
  );

  it.effect(
    "every guest call runs the one launcher, so none shows in its arguments a value it was given",
    () =>
      Effect.gen(function* () {
        const { runtime, machine } = yield* based;
        const argvs: Array<readonly string[]> = [];
        const given = ["env-value-5be1", "argv-word-91c3"];
        const keyBody = operatorKey.split(" ")[1] ?? operatorKey;

        const recording = Runtime.of({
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
        yield* identify(recording, machine);
        yield* prepareGuest(recording, machine);
        yield* leave(recording, machine, "stop", 10);
        yield* runCommand(recording, {
          machine,
          argv: ["/bin/echo", "argv-word-91c3", ""],
          env: { TOKEN: "env-value-5be1" },
        });

        const shown = argvs.flatMap((argv) =>
          [...given, keyBody].filter((value) =>
            argv.some((argument) => argument.includes(value))
          )
        );

        expect(argvs).toHaveLength(8);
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
        const { runtime, fake, machine } = yield* based;
        const root = fake.root(machine.name) ?? "";

        yield* prepareBase(runtime, machine);

        const once = yield* Effect.all([
          readFile(path.join(root, "etc/passwd")),
          readFile(path.join(root, "etc/sudoers.d/clankerbox")),
          readFile(path.join(root, "etc/ssh/sshd_config.d/10-clankerbox.conf")),
        ]);

        yield* prepareBase(runtime, machine);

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
        const { runtime, bin, machine } = yield* based;

        yield* remove(path.join(bin, "apt-get"));

        const error = yield* Effect.flip(prepareBase(runtime, machine));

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
        const { runtime, fake, machine } = yield* based;
        const root = fake.root(machine.name) ?? "";

        yield* prepareBase(runtime, machine);
        yield* runSetup(
          runtime,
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
    "a setup that runs past its timeout is cut off, saying so with the output it had",
    () =>
      Effect.gen(function* () {
        const { runtime, machine } = yield* preparedForSetup;

        const error = yield* Effect.flip(
          runSetup(
            runtime,
            machine,
            {
              script: "#!/bin/sh\necho started\nsleep 30\n",
              timeoutSeconds: 1,
            },
            undefined
          )
        );

        expect(error).toMatchObject({ _tag: "ScriptFailed", script: "setup" });
        expect(error.message).toBe(
          "setup ran past its 1s timeout; its last output:\nstarted"
        );
      })
  );

  it.effect(
    "a new instance reseeds, writes the machine ID and the instance, and runs start",
    () =>
      Effect.gen(function* () {
        const where = yield* guest();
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
      const where = yield* guest();

      yield* remove(path.join(where.bin, "perl"));
      yield* remove(path.join(where.root, "usr", "bin"));
      yield* remove(path.join(where.root, "bin"));
      yield* symlink("/bin/cat", path.join(where.bin, "cat"));

      const { code, output } = yield* prepare(where, "aaaa1111");

      expect(code).toBe(1);
      expect(output).toContain("preparation needs perl");
      expect(
        yield* isMissing(path.join(where.root, "var/lib/clankerbox/instance"))
      ).toBe(true);
    })
  );

  it.effect("on macOS the seed write is the whole reseed", () =>
    Effect.gen(function* () {
      const where = yield* guest("Darwin");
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
        const where = yield* guest();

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
      const where = yield* guest();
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
    "the same instance skips identity, but start runs and the key is printed again",
    () =>
      Effect.gen(function* () {
        const where = yield* guest();

        yield* withHostKeys(where.root);
        yield* hook(
          where.root,
          "new-identity",
          `echo hook >>"$CLANKERBOX_ROOT/hooks"`
        );
        yield* hook(
          where.root,
          "start",
          `echo start >>"$CLANKERBOX_ROOT/starts"`
        );

        const first = yield* prepare(where, "aaaa1111");
        const callsAfterFirst = yield* calls(where.root);
        const second = yield* prepare(where, "aaaa1111");

        expect(first.code).toBe(0);
        expect(second.code, second.output).toBe(0);
        expect(yield* calls(where.root)).toStrictEqual(callsAfterFirst);
        expect(yield* read(where.root, "hooks")).toBe("hook\n");
        expect(yield* read(where.root, "starts")).toBe("start\nstart\n");
        expect(hostKeyIn(second.output)).toBe(hostKeyIn(first.output));
      })
  );

  it.effect(
    "another instance, as after a fork or a restore under a reused name, re-mints again",
    () =>
      Effect.gen(function* () {
        const where = yield* guest();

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
    "new-identity sees the new machine ID; when it fails, the instance stays old so it runs again",
    () =>
      Effect.gen(function* () {
        const where = yield* guest();

        yield* hook(
          where.root,
          "new-identity",
          `cat "$CLANKERBOX_ROOT/var/lib/clankerbox/machine-id"; echo "hook broke" >&2; exit 4`
        );

        const { code, output } = yield* prepare(where, "aaaa1111");

        expect(code).toBe(4);
        expect(output).toContain("dev");
        expect(output).toContain("hook broke");
        expect(
          yield* isMissing(path.join(where.root, "var/lib/clankerbox/instance"))
        ).toBe(true);
      })
  );

  it.effect("a failing start fails preparation with its output", () =>
    Effect.gen(function* () {
      const where = yield* guest();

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
        const where = yield* guest();

        yield* withHostKeys(where.root);

        const sshd = yield* listener(where.root, "sshd");
        const { code, output } = yield* prepare(where, "aaaa1111");

        expect(code, output).toBe(0);
        yield* sshd.hup;
      })
  );

  it.effect("a stale sshd.pid naming another process is left alone", () =>
    Effect.gen(function* () {
      const where = yield* guest();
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
