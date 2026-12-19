import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import { maxExecOptionsBytes } from "@gjermundgaraba/clankerbox-sdk/session-http";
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
import { Deferred, Effect, Exit, Fiber, Logger, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import { connected } from "../src/connection.ts";
import { runPrivate } from "../src/exec.ts";
import {
  identityScript,
  newIdentity,
  prepare as prepareGuest,
  prepareBase,
  rotate,
  rotateScript,
  startScript,
  runBuild,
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
        `${identityScript}\n${rotateScript}\n${startScript}`,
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

const builder = Effect.tap(based, ({ guest, machine }) =>
  prepareBase(guest, machine)
);

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "build and shutdown inputs stay off the runtime command line and disk while running",
    () =>
      Effect.gen(function* () {
        const { runtime, machine, fake } = yield* based;
        const root = fake.root(machine.name) ?? "";
        const argvs: Array<readonly string[]> = [];
        const env = { TOKEN: "private-value-91c3" };

        const script = [
          "#!/bin/sh",
          ": private-script-b62e",
          'grep -rlF -e private-script-b62e -e "$TOKEN" "$CLANKERBOX_ROOT" >"$CLANKERBOX_ROOT/holding" || true',
        ].join("\n");

        const recording = yield* connected({
          ...runtime,
          exec: (target, command) => {
            argvs.push(command.argv);

            return runtime.exec(target, command);
          },
        });

        yield* prepareBase(recording, machine);
        yield* runBuild(recording, machine, "build", { script }, env);
        yield* rotate(recording, machine);
        yield* newIdentity(recording, machine);
        yield* prepareGuest(recording, machine);
        yield* runPrivate(
          recording,
          machine,
          "beforeStop",
          {
            argv: ["/bin/sh", "-c", 'test -n "$TOKEN"', "private-argv"],
            env,
          },
          10
        );

        expect(argvs).not.toHaveLength(0);
        expect(JSON.stringify(argvs)).not.toContain("private-");
        expect(JSON.stringify(argvs)).not.toContain("admin");
        expect(yield* read(root, "holding")).toBe("");
      })
  );

  it.effect(
    "the complete encoded options must fit before any part is dispatched",
    () =>
      Effect.gen(function* () {
        const { runtime, machine } = yield* based;
        let sent = false;

        const recording = yield* connected({
          ...runtime,
          exec: (target, command) =>
            runtime.exec(target, {
              ...command,
              input: Stream.tap(command.input, (bytes) =>
                Effect.sync(() => {
                  sent ||= bytes.length === 1 && bytes[0] === 43;
                })
              ),
            }),
        });

        const error = yield* Effect.flip(
          runPrivate(
            recording,
            machine,
            "beforeStop",
            {
              argv: ["/bin/true"],
              env: { TOKEN: "é".repeat(maxExecOptionsBytes / 2 - 1) },
            },
            10
          )
        );

        expect(error).toMatchObject({ reason: { _tag: "refused" } });
        expect(sent).toBe(false);
      })
  );

  for (const dispatched of [false, true]) {
    it.effect(
      dispatched
        ? "cancelling a build as its payload leaves ends the command"
        : "a build deadline during verification leaves the guest untouched and reports its deadline",
      () =>
        Effect.gen(function* () {
          const { runtime, fake, machine } = yield* based;
          const root = fake.root(machine.name) ?? "";
          const blocked = yield* Deferred.make<undefined>();
          const script = "echo build-payload";

          const stalled = yield* connected({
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

          const build = yield* Effect.forkChild(
            runBuild(stalled, machine, "build", {
              script,
              timeoutSeconds: 1,
            }).pipe(Effect.flip)
          );

          yield* Deferred.await(blocked);

          if (dispatched) {
            yield* Fiber.interrupt(build);
          } else {
            expect(yield* Fiber.join(build)).toMatchObject({
              _tag: "ScriptFailed",
              script: "build",
              reason: { _tag: "deadline", timeoutSeconds: 1 },
            });
          }

          expect(
            yield* isMissing(path.join(root, "var/run/clankerbox-ended"))
          ).toBe(!dispatched);
        })
    );
  }

  it.effect(
    "a deadline survives a cleanup defect without disclosing the command or its output",
    () => {
      const logged: unknown[] = [];

      return Effect.gen(function* () {
        const { guest, fake, machine } = yield* builder;
        const root = fake.root(machine.name) ?? "";

        const late = yield* Effect.forkChild(
          Effect.flip(
            runBuild(guest, machine, "beforeSnapshot", {
              script:
                'echo private-output >&2; echo ready >"$CLANKERBOX_ROOT/running"; sleep 30\n',
              timeoutSeconds: 1,
            })
          )
        );

        yield* waitFor(path.join(root, "running"), "ready");
        fake.dieNext("exec", "private-defect");

        const error = yield* Fiber.join(late);

        expect(error).toMatchObject({
          _tag: "ScriptFailed",
          script: "beforeSnapshot",
          reason: { _tag: "deadline", timeoutSeconds: 1 },
        });
        expect(JSON.stringify(logged)).toContain("may still run");
        expect(JSON.stringify([logged, error])).not.toContain("private-");
      }).pipe(
        Effect.provide(
          Logger.layer([Logger.make(({ message }) => logged.push(message))])
        )
      );
    }
  );

  it.effect(
    "a base with sshd gets passwordless sudo for admin and refuses root login without starting sshd",
    () =>
      Effect.gen(function* () {
        const { guest, fake, machine } = yield* based;
        const root = fake.root(machine.name) ?? "";
        const sshd = path.join(root, "usr/sbin/sshd");
        yield* mkdir(path.dirname(sshd));
        yield* write(sshd, "#!/bin/sh\nexit 1\n");
        yield* chmod(sshd, 0o755);

        yield* prepareBase(guest, machine);

        const once = yield* Effect.all([
          readFile(path.join(root, "etc/passwd")),
          readFile(path.join(root, "etc/sudoers.d/clankerbox")),
          readFile(path.join(root, "etc/ssh/sshd_config.d/10-clankerbox.conf")),
        ]);

        yield* prepareBase(guest, machine);
        yield* prepareGuest(guest, machine);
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

  it.effect("inherited host keys are replaced after reseeding", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();

      yield* withHostKeys(where.root);

      const { code, output } = yield* prepare(where, "aaaa1111");

      expect(code, output).toBe(0);
      expect(yield* calls(where.root)).toStrictEqual([
        `perl ${where.root}/dev/urandom`,
        `ssh-keygen -q -t ed25519 -N  -f ${where.root}/etc/ssh/ssh_host_ed25519_key`,
      ]);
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
      expect(derived.stdout).toMatch(/^ssh-ed25519 /u);
      const key = yield* readFile(path.join(ssh, "ssh_host_ed25519_key.pub"));
      expect(key.split(" ").slice(0, 2)).toStrictEqual(
        derived.stdout.trim().split(" ").slice(0, 2)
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

        const key = "etc/ssh/ssh_host_ed25519_key.pub";
        const minted = yield* read(root, key);
        yield* prepareGuest(guest, machine);
        yield* prepareGuest(guest, machine);

        expect(yield* read(root, "dev/random")).toMatch(/^[0-9a-f]{128}$/u);
        expect(yield* read(root, "starts")).toBe("start\nstart\n");
        expect(yield* read(root, key)).toBe(minted);
      })
  );

  it.effect("another instance under a reused name re-mints again", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();

      yield* withHostKeys(where.root);

      const first = yield* prepare(where, "aaaa1111");
      expect(first.code, first.output).toBe(0);
      const key = "etc/ssh/ssh_host_ed25519_key.pub";
      const before = yield* read(where.root, key);
      const second = yield* prepare(where, "bbbb2222");

      expect(second.code, second.output).toBe(0);
      expect(yield* read(where.root, key)).not.toBe(before);
      expect(yield* read(where.root, "var/lib/clankerbox/instance")).toBe(
        "bbbb2222\n"
      );
    })
  );

  it.effect(
    "new-identity sees both enrolled IDs and fails preparation on error",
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
      })
  );

  it.effect("a failing start fails preparation with its output", () =>
    Effect.gen(function* () {
      const where = yield* guestFiles();

      yield* hook(where.root, "start", `echo "hook failed"; exit 2`);

      const { code, output } = yield* prepare(where, "aaaa1111");

      expect(code).toBe(2);
      expect(output).toContain("hook failed");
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
});
