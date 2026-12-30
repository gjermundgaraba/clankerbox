import { randomBytes } from "node:crypto";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { layer } from "@effect/vitest";
import {
  attachTerminal,
  download,
  exec,
  followTerminal,
  inspectTerminal,
  readFile,
  readTerminal,
  runCommand,
  runTerminal,
  sendTerminal,
  stopTerminal,
  writeFile,
} from "@gjermundgaraba/clankerbox-sdk/node";
import type { Session, Terminal } from "@gjermundgaraba/clankerbox-sdk/node";
import {
  observeTerminal,
  prepareTerminal,
  watchTerminal,
} from "@gjermundgaraba/clankerbox-sdk/terminal-hold";
import { hello } from "@gjermundgaraba/clankermux/control";
import {
  encodeFrame,
  FrameType,
  parseFrame,
  parseOutput,
} from "@gjermundgaraba/clankermux/proto";
import { Deferred, Effect, Fiber, Schema, Stream } from "effect";
import { expect } from "vite-plus/test";

import { eventually, shippedMachine } from "./support.ts";

const json = (type: FrameType, channel: number, body: unknown) =>
  encodeFrame(type, channel, Buffer.from(JSON.stringify(body)));

const input = (text: string) =>
  encodeFrame(FrameType.Input, 1, Buffer.from(text));

const call = (method: string, params: unknown) =>
  json(FrameType.Request, 0, { id: 1, method, params });

const paste = (session: string, text: string) =>
  call("send", {
    session,
    data: Buffer.from(text).toString("base64"),
    paste: true,
  });

const viewport = { cols: 99, rows: 40 };

const welcome = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      capabilities: Schema.Array(Schema.String),
      incarnation: Schema.NonEmptyString,
    })
  )
);

const viewer = (
  link: Session,
  terminal: Terminal,
  access: "watch" | "interact"
) =>
  Effect.gen(function* () {
    const { frames, write } = yield* attachTerminal(link, terminal, access);
    const pull = yield* Stream.toPull(Stream.rechunk(frames, 1));
    const next = Effect.map(pull, ([bytes]) => parseFrame(bytes, 1_048_576));

    yield* write(json(FrameType.Hello, 0, hello(access, "ghostty-vt@1.1.0")));
    const greeting = yield* next;
    expect(greeting.header.type).toBe(FrameType.Welcome);

    const { capabilities, incarnation } = welcome(
      Buffer.from(greeting.payload).toString()
    );

    expect(capabilities).toContain("session-scoped");

    yield* write(json(FrameType.Open, 1, { session: terminal.id, viewport }));
    expect((yield* next).header.type).toBe(FrameType.Attached);

    yield* next.pipe(
      Effect.repeat({
        until: (frame) => frame.header.type === FrameType.SnapshotEnd,
      })
    );

    const see = Effect.fnUntraced(function* (token: string) {
      let text = "";

      while (!text.includes(token)) {
        const frame = yield* next;

        if (frame.header.type === FrameType.Output) {
          text =
            text.slice(-token.length) +
            Buffer.from(parseOutput(frame.payload)?.bytes ?? []).toString();
        } else {
          expect([FrameType.Reply, FrameType.Resized]).toContain(
            frame.header.type
          );
        }
      }
    });

    return { write, next, see, incarnation };
  });

const discard = () => Effect.void;

layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect(
    "a terminal viewer cannot change target or gain control and only an interactor can type, paste or resize",
    () =>
      Effect.gen(function* () {
        const { connect } = yield* shippedMachine;
        const link = yield* connect;
        const plain = yield* link.open("terminal");

        const launch = Buffer.from(
          JSON.stringify({ method: "run", params: { argv: ["true"] } })
        );

        const length = Buffer.alloc(4);
        length.writeUInt32BE(launch.length);
        yield* plain.write(Buffer.concat([length, launch]));
        yield* plain.end;
        expect(yield* Effect.flip(Stream.runDrain(plain.output))).toMatchObject(
          {
            _tag: "OperationFailed",
            detail: "invalid",
          }
        );

        const terminal = yield* runTerminal(link, { argv: ["cat"] });
        const other = yield* runTerminal(link, { argv: ["cat"] });

        const client = yield* viewer(link, terminal, "watch");
        yield* client.write(call("inspect", { session: terminal.id }));
        expect((yield* client.next).header.type).toBe(FrameType.Reply);
        yield* client.write(encodeFrame(FrameType.Close, 1, Buffer.alloc(0)));
        expect((yield* client.next).header.type).toBe(FrameType.Closed);
        yield* client.write(json(FrameType.Open, 2, { session: other.id }));
        expect(yield* Effect.flip(client.next)).toMatchObject({
          reason: "invalid",
        });

        for (const [access, frame] of [
          ["watch", input("typed\n")],
          ["watch", paste(terminal.id, "pasted\n")],
          ["watch", json(FrameType.Viewport, 1, viewport)],
          ["watch", call("list", {})],
          ["interact", paste(other.id, "wrong\n")],
          ["interact", call("stop", { session: terminal.id })],
          ["watch", call("inspect", { session: other.id })],
        ] as const) {
          const peer = yield* viewer(link, terminal, access);
          yield* peer.write(frame);
          expect(yield* Effect.flip(peer.next)).toMatchObject({
            reason: "invalid",
          });
        }

        for (const target of [terminal, other]) {
          yield* stopTerminal(link, target);

          const done = yield* followTerminal(link, target, {
            after: 0,
            timeoutMs: 5000,
          });

          expect(done.exit).toBeDefined();
          expect(done.data).toHaveLength(0);
        }
      })
  );

  it.effect(
    "preparation cannot launch a command after disconnect and a watch follows exec to leader exit before PTY drain",
    () =>
      Effect.gen(function* () {
        const { connect } = yield* shippedMachine;
        const link = yield* connect;

        const account =
          process.env["CLANKERBOX_LIVE"] === "1" ? { user: "admin" } : {};

        expect(
          yield* Effect.flip(
            runTerminal(link, {
              ...account,
              argv: ["true"],
              cwd: "/dev/null/non-directory",
              keepAwake: true,
            })
          )
        ).toMatchObject({ _tag: "TerminalFailure", reason: "invalid" });

        const cut = yield* Effect.scoped(
          prepareTerminal(link, {
            ...account,
            argv: ["sh", "-c", "echo ran"],
          })
        );

        const aborted = yield* followTerminal(
          link,
          { ...account, id: cut.session },
          { after: 0, timeoutMs: 5000 }
        );

        expect(aborted.data).toHaveLength(0);
        expect(aborted.exit).toBeDefined();

        const prepared = yield* prepareTerminal(link, {
          ...account,
          cwd: ".",
          argv: [
            "perl",
            "-MCwd",
            "-MPOSIX",
            "-e",
            [
              'die unless Cwd::abs_path($ENV{HOME}) eq Cwd::getcwd() && -t STDIN && $ENV{VALUE} eq "set";',
              '$|=1; print "$$:$<:$ENV{CLANKERMUX_SESSION}\n";',
              "<STDIN>;",
              '$SIG{HUP}="IGNORE";',
              "pipe(my $reader, my $writer) or die;",
              "if (!fork) { POSIX::setsid(); close $writer; sleep 2; exit }",
              "close $writer; <$reader>;",
              "exit 17;",
            ].join(" "),
          ],
          env: {
            VALUE: "set",
            PATH: "/usr/bin:/bin",
            CLANKERMUX_SESSION: "unused",
          },
        });

        const ref = { ...account, id: prepared.session };
        const observer = yield* connect;
        const { identity, exited } = yield* watchTerminal(observer, prepared);
        const ending = yield* Effect.forkChild(exited);
        yield* prepared.dispatch;

        const live = yield* eventually(
          followTerminal(link, ref, { after: 0 }),
          ({ data }) => data.length > 0
        );

        expect(Buffer.from(live.data).toString().trim()).toBe(
          `${identity.pid}:${prepared.uid}:${ref.id}`
        );
        expect((yield* inspectTerminal(link, ref)).argv).toStrictEqual([
          expect.stringMatching(/\/gate$/u),
        ]);
        yield* observeTerminal(observer, { ...identity, birth: "stale" });
        expect(ending.pollUnsafe()).toBeUndefined();
        yield* sendTerminal(link, ref, Buffer.from("finish\n"));
        yield* Fiber.join(ending);

        // Why: macOS revokes the controlling terminal when its session leader exits, even with an open slave.
        if (process.platform === "linux") {
          expect(
            (yield* followTerminal(link, ref, { after: 0 })).exit
          ).toBeUndefined();
        }

        const done = yield* followTerminal(link, ref, {
          after: 0,
          timeoutMs: 5000,
        });

        expect(done.exit).toStrictEqual({ code: 17 });
        expect(
          (yield* readTerminal(link, ref, { timeoutMs: 0 })).exit
        ).toStrictEqual(done.exit);
        yield* observeTerminal(observer, identity);
      })
  );

  it.effect(
    "a detached command reads EOF without a PTY and a new connection gets the merged log and exit",
    () =>
      Effect.gen(function* () {
        const { connect } = yield* shippedMachine;

        const ref = yield* Effect.scoped(
          Effect.flatMap(connect, (link) =>
            runCommand(link, {
              argv: [
                "sh",
                "-ec",
                "test ! -t 0; test ! -t 1; test ! -t 2; cat; echo out; echo err >&2; exit 23",
              ],
            })
          )
        );

        const link = yield* connect;

        const done = yield* followTerminal(link, ref, {
          after: 0,
          timeoutMs: 5000,
        });

        expect(done.exit).toStrictEqual({ code: 23 });
        expect(Buffer.from(done.data).toString()).toBe("out\nerr\n");
        const log = yield* readFile(link, { path: ref.log });
        expect(Buffer.from(log)).toStrictEqual(Buffer.from(done.data));
      })
  );

  it.effect(
    "a menu is read once its screen is still, takes keys in its own mode and leaves its log as text after exit",
    () =>
      Effect.gen(function* () {
        const { connect } = yield* shippedMachine;
        const link = yield* connect;

        const ref = yield* runTerminal(link, {
          argv: [
            "sh",
            "-ec",
            String.raw`stty raw -echo; printf '\033[?1h\033[2J\033[31mold\033[HPick one'; key=$(dd bs=1 count=3 2>/dev/null | tail -c 2); printf '\033[2Jgot %s' "$key"; exit 5`,
          ],
        });

        const menu = yield* readTerminal(link, ref, {
          timeoutMs: 20_000,
          stillMs: 500,
        });

        expect(menu.text.trimEnd()).toBe("Pick one");
        expect(menu.exit).toBeUndefined();

        yield* sendTerminal(link, ref, { keys: ["up"] });
        const done = yield* readTerminal(link, ref, { timeoutMs: 5000 });
        expect(done).toMatchObject({
          text: "oldPick onegot OA",
          exit: { code: 5 },
        });

        const log = yield* readFile(link, { path: ref.log });
        expect(Buffer.from(log).toString()).toContain("\u001B[2Jgot OA");
      })
  );

  it.effect(
    "two viewers share a PTY and a fresh machine connection rejoins the live process with independent output cursors",
    () =>
      Effect.gen(function* () {
        const { connect } = yield* shippedMachine;

        const {
          terminal,
          cursor: before,
          pid,
          incarnation,
        } = yield* Effect.scoped(
          Effect.gen(function* () {
            const link = yield* connect;

            const ref = yield* runTerminal(link, {
              cwd: ".",
              argv: [
                "sh",
                "-ec",
                'read value; test . -ef "$HOME"; test "${XDG_STATE_HOME:-$HOME/.local/state}" = "$HOME/.local/state"; stty -echo; echo "saved-$value"; read key; printf "%s/%s/%s" "$$" "$value" "$key"; exit 17',
              ],
            });

            const watch = yield* viewer(link, ref, "watch");
            const writer = yield* viewer(link, ref, "interact");
            const resized = { cols: 92, rows: 30 };
            yield* writer.write(json(FrameType.Viewport, 1, resized));

            const info = yield* eventually(
              inspectTerminal(link, ref),
              (screen) =>
                screen.cols === resized.cols && screen.rows === resized.rows
            );

            expect(info.pid).toBeDefined();
            expect(info.attachments).toMatchObject([
              { read_only: true },
              { read_only: false, viewport: resized },
            ]);
            expect(info.attachments[0]?.viewport).toBeUndefined();
            yield* writer.write(input("typed-"));
            yield* writer.write(paste(ref.id, "paste\n"));

            for (const client of [watch, writer]) {
              yield* client.see("saved-typed-paste\r\n");
            }

            const cursor = yield* followTerminal(link, ref, { after: 0 });
            expect(cursor.exit).toBeUndefined();
            expect(Buffer.from(cursor.data).toString()).toContain(
              "saved-typed-paste"
            );

            return {
              terminal: ref,
              cursor,
              pid: info.pid,
              incarnation: watch.incarnation,
            };
          })
        );

        const link = yield* connect;
        const rejoined = yield* viewer(link, terminal, "watch");
        expect(rejoined.incarnation).toBe(incarnation);
        expect((yield* inspectTerminal(link, terminal)).pid).toBe(pid);
        yield* sendTerminal(link, terminal, Buffer.from("finish\n"));

        const rest = yield* followTerminal(link, terminal, {
          after: before.next,
          timeoutMs: 5000,
        });

        expect(rest.exit).toStrictEqual({ code: 17 });
        expect(Buffer.from(rest.data).toString()).toBe(
          `${pid}/typed-paste/finish`
        );

        const all = yield* followTerminal(link, terminal, { after: 0 });
        expect(Buffer.from(all.data)).toStrictEqual(
          Buffer.concat([before.data, rest.data])
        );
        expect(all.exit).toStrictEqual(rest.exit);
      })
  );

  it.effect(
    "a stalled terminal viewer does not block typing, a file transfer or cancellation of an ordinary command",
    () =>
      Effect.gen(function* () {
        const { connect, dir } = yield* shippedMachine;
        const link = yield* connect;

        const ref = yield* runTerminal(link, {
          argv: [
            "sh",
            "-ec",
            'read go; dd if=/dev/zero bs=16384 count=16 2>/dev/null; echo ready; read key; printf "got-%s" "$key"',
          ],
        });

        yield* viewer(link, ref, "watch");
        const writer = yield* viewer(link, ref, "interact");
        yield* writer.write(input("go\n"));
        yield* writer.see("ready");

        const started = yield* Deferred.make<string>();

        const command = yield* Effect.forkChild(
          exec(link, {
            argv: ["sh", "-ec", "echo $$; exec sleep 60"],
            stdout: (bytes) =>
              Deferred.succeed(
                started,
                Buffer.from(bytes).toString().trim()
              ).pipe(Effect.asVoid),
            stderr: discard,
          })
        );

        const child = yield* Deferred.await(started);
        expect(child).toMatch(/^\d+$/u);

        const file = { path: path.join(dir, ref.id) };
        const data = randomBytes(262_144);
        yield* writeFile(link, { ...file, data });
        const read = yield* Stream.toPull(download(link, file));
        const first = yield* read;
        yield* Fiber.interrupt(command);
        yield* writer.write(input("ok\n"));

        const tail = yield* followTerminal(link, ref, {
          after: 0,
          maxBytes: 6,
          timeoutMs: 5000,
        });

        expect(tail).toMatchObject({
          incomplete: false,
          exit: { code: 0 },
          gap: tail.next - 6,
        });
        expect(Buffer.from(tail.data).toString()).toBe("got-ok");

        const rest = yield* Stream.runCollect(
          Stream.fromPull(Effect.succeed(read))
        );

        expect(data.equals(Buffer.concat([...first, ...rest]))).toBe(true);

        yield* eventually(
          exec(link, {
            argv: ["sh", "-c", '! kill -0 "$1" 2>/dev/null', "check", child],
            stdout: discard,
            stderr: discard,
          }),
          (status) => status._tag === "Exited" && status.code === 0
        );
      })
  );
});
