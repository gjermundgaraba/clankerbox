import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Exit, FileSystem, Scope, Stream } from "effect";

import { CannotStart } from "../../runtime.ts";
import type { Command, Execution } from "../../runtime.ts";
import { cliIn, expect, files } from "../process.ts";

export interface Pin {
  readonly host: string;
  readonly port: number;
  readonly hostKey: string;
}

interface Pins {
  readonly last: Effect.Effect<Pin, Internal>;
  readonly fresh: Effect.Effect<Pin, Internal>;
}

const sshKeyUser = "user";

const logLimit = 4096;

const refusedKey = /(?:^|\n)Host key verification failed\.\r?\n?$/u;

const failed = () => new Internal({ message: "Boat's SSH connection failed" });

const quoted = (word: string): string =>
  `'${word.replaceAll("'", String.raw`'\''`)}'`;

const remoteCommand = ({ argv }: Command): string =>
  ["sudo", "-n", "--", ...argv].map(quoted).join(" ");

export const make = (stateDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = `${stateDir}/boat`;

    if (!(yield* files(`read ${stateDir}`, fs.exists(stateDir)))) {
      yield* files(
        `make ${stateDir} (create its parent first)`,
        fs.makeDirectory(stateDir, { mode: 0o700 })
      );
    }

    const identity = `${dir}/id_ed25519`;

    const cli = yield* cliIn({
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
    });

    const ownerOnly = (what: string, path: string, mends: string) =>
      Effect.gen(function* () {
        const { mode } = yield* files(`read ${path}`, fs.stat(path));

        if ((mode & 0o077) !== 0) {
          return yield* new CannotStart({
            message: `the host's boat ${what} ${path} has mode ${(mode & 0o777).toString(8)}, and the key must be its owner's alone: ${mends}`,
          });
        }
      });

    yield* (yield* files(`read ${dir}`, fs.exists(dir)))
      ? ownerOnly("key folder", dir, `chmod 700 it`)
      : files(`make ${dir}`, fs.makeDirectory(dir, { mode: 0o700 }));

    const keygen = cli
      .run(
        "ssh-keygen",
        [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-C",
          "clankerbox-host",
          "-f",
          identity,
        ],
        `ssh-keygen ${identity}`
      )
      .pipe(Effect.flatMap((ran) => expect(ran, `ssh-keygen ${identity}`)));

    yield* (yield* files(`read ${identity}`, fs.exists(identity)))
      ? ownerOnly(
          "key",
          identity,
          `OpenSSH takes no private key others can read, so chmod 600 it, or delete it and ${identity}.pub for a new one`
        )
      : keygen;

    const publicKey = (yield* files(
      `read ${identity}.pub`,
      fs.readFileString(`${identity}.pub`)
    )).trim();

    const attempt = (
      alias: string,
      pin: Pin,
      command: Command,
      refresh?: Pins["fresh"]
    ): Effect.Effect<Execution, Internal, Scope.Scope> =>
      Effect.gen(function* () {
        const work = yield* fs
          .makeTempDirectoryScoped({ prefix: "clankerbox-boat-ssh-" })
          .pipe(
            Effect.mapError(
              (error) =>
                new Internal({
                  message: `couldn't make a folder for an ssh connection: ${error.message}`,
                })
            )
          );

        const knownHosts = `${work}/known_hosts`;
        const log = `${work}/ssh.log`;

        yield* files(
          `write ${knownHosts}`,
          fs.writeFileString(knownHosts, `${alias} ${pin.hostKey}\n`)
        );

        yield* files(
          `create ${log}`,
          fs.writeFileString(log, "", { mode: 0o600 })
        );

        const scope = yield* Effect.scope;
        const session = yield* Scope.fork(scope);

        const execution = yield* cli
          .exec(
            "ssh",
            [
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
              "GlobalKnownHostsFile=/dev/null",
              "-o",
              `HostKeyAlias=${alias}`,
              "-o",
              "ConnectTimeout=20",
              "-o",
              "ServerAliveInterval=15",
              "-o",
              "ServerAliveCountMax=4",
              "-o",
              "LogLevel=ERROR",
              "-E",
              log,
              "-p",
              String(pin.port),
              "-l",
              sshKeyUser,
              "--",
              pin.host,
              remoteCommand(command),
            ],
            command,
            `ssh to ${alias}`
          )
          .pipe(Scope.provide(session));

        let answered = false;

        const outcome = yield* Effect.cached(
          Effect.gen(function* () {
            const code = yield* execution.exitCode;

            const logText =
              code === 255
                ? yield* fs
                    .stream(log, { bytesToRead: logLimit + 1 })
                    .pipe(
                      Stream.decodeText({ encoding: "latin1" }),
                      Stream.mkString,
                      Effect.mapError(failed)
                    )
                : "";

            if (logText === "") {
              return { output: Stream.empty, exitCode: Effect.succeed(code) };
            }

            if (
              answered ||
              refresh === undefined ||
              logText.length > logLimit ||
              !refusedKey.test(logText)
            ) {
              return yield* failed();
            }

            yield* Scope.close(session, Exit.void);
            const next = yield* refresh;

            if (next.hostKey === pin.hostKey) {
              return yield* failed();
            }

            return yield* Scope.provide(scope)(attempt(alias, next, command));
          })
        );

        return {
          output: Stream.concat(
            Stream.tap(execution.output, (chunk) =>
              Effect.sync(() => {
                answered ||= chunk.length > 0;
              })
            ),
            Stream.unwrap(Effect.map(outcome, (next) => next.output))
          ),
          exitCode: Effect.flatMap(outcome, (next) => next.exitCode),
        };
      });

    const exec = (alias: string, pins: Pins, command: Command) =>
      Effect.flatMap(pins.last, (pin) =>
        attempt(alias, pin, command, pins.fresh)
      );

    return { publicKey, exec };
  });
