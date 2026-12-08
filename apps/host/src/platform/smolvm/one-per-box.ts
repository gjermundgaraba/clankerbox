import { createServer } from "node:net";
import type { Server } from "node:net";

import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FiberSet } from "effect";
import type { Scope } from "effect";

import { CannotStart } from "../../runtime.ts";

// smolvm's VM UID registry is per data root, but the allocator starts at the same UID in each:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/manager.rs#L1732-L1740
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/process.rs#L1872-L1881
// Its systemd scope names depend only on the VM name:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/systemd_scope.rs#L469-L471
// Linux releases an abstract socket name once its last open reference closes:
// https://man7.org/linux/man-pages/man7/unix.7.html
export const boxLock = "\0clankerbox-smolvm-host";

const held = (lock: string): CannotStart => {
  const name = lock.slice(1);

  return new CannotStart({
    message: `another process holds @${name}, the abstract socket a smolvm host holds to keep a box to one host: another smolvm host, as smolvm counts every VM's uid up from the same base in each host's state, so two hosts would run VMs under the same uids, or a process that took the name first; sudo ss -xlp | grep ${name} names its PID, so stop it first`,
  });
};

const bound = (
  lock: string,
  warn: (message: string) => void
): Effect.Effect<Server, CannotStart | Internal> =>
  Effect.callback((resume) => {
    const server = createServer((socket) => {
      socket.destroy();
    });

    const refused = (error: NodeJS.ErrnoException) => {
      resume(
        Effect.fail(
          error.code === "EADDRINUSE"
            ? held(lock)
            : new Internal({
                message: `couldn't take @${lock.slice(1)}, the lock that keeps a box to one smolvm host: ${error.message}`,
              })
        )
      );
    };

    server.once("error", refused);

    server.listen({ path: lock }, () => {
      server.off("error", refused);
      server.on("error", (error) => {
        warn(
          `@${lock.slice(1)}, the lock that keeps a box to one smolvm host: ${error.message}`
        );
      });
      server.unref();
      resume(Effect.succeed(server));
    });
  });

export const aloneOnBox = (
  lock: string
): Effect.Effect<void, CannotStart | Internal, Scope.Scope> =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntime<never, unknown, never>();

    yield* Effect.acquireRelease(
      bound(lock, (message) => {
        run(Effect.logWarning(message));
      }),
      (server) =>
        Effect.sync(() => {
          server.close();
        })
    );
  });
