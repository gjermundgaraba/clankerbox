import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";

const leader = [
  'exec <"$1/in" >"$1/out" 2>"$1/err" 3>"$1/code"',
  "shift",
  '"$@" 3>&- 4<&-',
  "printf '%s\\n' \"$?\" >&3",
  "exec 0<&- 1>&- 2>&- 3>&-",
  "read -r _ <&4",
  "kill -s KILL 0",
].join("\n");

interface Started {
  readonly leader: ChildProcess;
  readonly root: string;
}

export const guestGroups = () => {
  const groups = new Set<Started>();

  const ended = async (started: Started) => {
    const { leader: child } = started;

    groups.delete(started);

    if (
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const exited = once(child, "exit");

      process.kill(-child.pid, "SIGKILL");
      await exited;
    }

    child.stdio[4]?.destroy();
  };

  const overFifos = (
    root: string,
    argv: readonly string[],
    env: NodeJS.ProcessEnv,
    fifos: string
  ) => {
    const child = spawn("/bin/sh", ["-c", leader, "leader", fifos, ...argv], {
      env,
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ignore", "pipe"],
    });

    const group = { leader: child, root };

    groups.add(group);
    child.once("exit", () => {
      groups.delete(group);
    });
  };

  return {
    overFifos,
    end: async (root: string) => {
      await Promise.all(
        groups
          .values()
          .filter((each) => each.root === root)
          .map(ended)
      );
    },
    endAll: async () => {
      await Promise.all([...groups].map(ended));
    },
  };
};
