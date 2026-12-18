import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { Effect } from "effect";

const endTerminals = (root: string) => {
  const base = path.join(root, "var/lib/clankerbox");

  if (globSync("terminals-*/s", { cwd: base }).length === 0) {
    return;
  }

  const rows = execFileSync("ps", ["-axww", "-o", "pid=,args="], {
    encoding: "utf8",
  });

  for (const row of rows.split("\n")) {
    const [pid, file, command] = row.trim().split(/\s+/u);

    if (file === path.join(base, "clankermux") && command === "serve") {
      process.kill(Number(pid), "SIGTERM");
    }
  }
};

export const guestRoots = Effect.gen(function* () {
  const aliases = new Map<string, string>();

  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync("/tmp/cbx-")),
    (base) =>
      Effect.sync(() => {
        for (const alias of aliases.values()) {
          endTerminals(alias);
        }

        rmSync(base, { recursive: true });
      })
  );

  return {
    // Why: Clankermux binds an absolute Unix socket path, limited to 103 bytes on Darwin.
    short(root: string) {
      const found = aliases.get(root);

      if (found !== undefined) {
        return found;
      }

      const alias = path.join(dir, String(aliases.size));
      symlinkSync(path.resolve(root), alias);
      aliases.set(root, alias);

      return alias;
    },
    stop(root: string) {
      const alias = aliases.get(root);

      if (alias !== undefined) {
        endTerminals(alias);
      }
    },
  };
});
