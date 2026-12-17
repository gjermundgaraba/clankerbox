import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Effect, Fiber, Schedule, Stream } from "effect";
import { expect } from "vite-plus/test";

import type { Interface, Target } from "../src/runtime.ts";

const poll = Schedule.spaced("20 millis");

const written = (file: string) =>
  Effect.repeat(
    Effect.sync(() => (existsSync(file) ? readFileSync(file, "utf8") : "")),
    { until: (text) => text.endsWith("\n"), schedule: poll }
  );

const holdsPid = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
};

const gone = (pid: number) =>
  Effect.repeat(
    Effect.sync(() => holdsPid(pid)),
    { until: (alive) => !alive, schedule: poll }
  );

const shell = (script: string) => ({
  argv: ["/bin/sh", "-c", script],
  input: Stream.empty,
});

export const cutAndLeftRunning = <E, R>(
  runtime: Interface,
  machine: Target,
  root: string,
  end: Effect.Effect<void, E, R>
) =>
  Effect.gen(function* () {
    const exec = yield* Effect.forkChild(
      Effect.scoped(
        Effect.flatMap(
          runtime.exec(
            machine,
            shell(
              'echo $$ > "$CLANKERBOX_ROOT/pid"; until [ -e "$CLANKERBOX_ROOT/go" ]; do sleep 0.05; done; (echo after); echo $? > "$CLANKERBOX_ROOT/ran"; exec sleep 30'
            )
          ),
          ({ exitCode }) => Effect.ignore(exitCode)
        )
      )
    );

    const pid = Number(yield* written(path.join(root, "pid")));

    yield* Fiber.interrupt(exec);
    yield* Effect.sync(() => {
      writeFileSync(path.join(root, "go"), "");
    });

    const ran = (yield* written(path.join(root, "ran"))).trim();

    expect(holdsPid(pid)).toBe(true);
    yield* end;
    yield* gone(pid);

    return ran;
  });
