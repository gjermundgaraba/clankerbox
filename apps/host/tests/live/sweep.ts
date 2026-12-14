import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";

import { Effect, Predicate } from "effect";

import type { ListedSnapshot, Sandbox } from "../../src/platform/boat/api.ts";
import { liveRun, runOfLabel } from "./marks.ts";

export interface Ledger {
  readonly run: string;
  readonly hostname: string;
  readonly pid: number;
  readonly copies: ReadonlySet<string>;
  readonly sources: ReadonlySet<string>;
}

type Machine = Pick<Sandbox, "id" | "labels">;

export interface Found {
  readonly machines: readonly Machine[];
  readonly copies: readonly ListedSnapshot[];
}

export interface Reading {
  readonly run: string;
  readonly ledgers: readonly Ledger[];
  readonly over: (ledger: Ledger) => boolean;
  readonly named: ReadonlySet<string>;
}

interface Selection {
  readonly swept: Found;
  readonly listed: Found;
  readonly over: ReadonlySet<string>;
}

const copiesBy = (ledgers: readonly Ledger[], machines: readonly Machine[]) => {
  const keys = new Set(ledgers.flatMap((ledger) => [...ledger.copies]));

  const sources = new Set([
    ...ledgers.flatMap((ledger) => [...ledger.sources]),
    ...machines.map(({ id }) => id),
  ]);

  return ({ name, sourceSandboxId: source }: ListedSnapshot) =>
    keys.has(name) || (source !== undefined && sources.has(source));
};

export const selected = (found: Found, reading: Reading): Selection => {
  const over = new Set(
    [
      ...reading.named,
      ...reading.ledgers.filter(reading.over).map((ledger) => ledger.run),
    ].filter((run) => run !== reading.run)
  );

  const runs = new Set([reading.run, ...over]);

  const ofRun = (machine: Machine, swept: boolean) => {
    const run = runOfLabel(machine.labels?.["cbx-host"]);

    return run !== undefined && runs.has(run) === swept;
  };

  const sweptMachines = found.machines.filter((machine) =>
    ofRun(machine, true)
  );

  const listedMachines = found.machines.filter((machine) =>
    ofRun(machine, false)
  );

  const sweptCopy = copiesBy(
    reading.ledgers.filter((ledger) => runs.has(ledger.run)),
    sweptMachines
  );

  const listedCopy = copiesBy(
    reading.ledgers.filter((ledger) => !runs.has(ledger.run)),
    listedMachines
  );

  return {
    swept: {
      machines: sweptMachines,
      copies: found.copies.filter(sweptCopy),
    },
    listed: {
      machines: listedMachines,
      copies: found.copies.filter(
        (copy) => !sweptCopy(copy) && listedCopy(copy)
      ),
    },
    over,
  };
};

export const sweepRead = <E, R>(
  ledgers: () => readonly Ledger[],
  listing: Effect.Effect<Found, E, R>,
  reading: Omit<Reading, "ledgers">
): Effect.Effect<Selection, E, R> =>
  Effect.zipWith(
    Effect.sync(() => {
      const read = ledgers();
      const ended = new Set(read.filter(reading.over).map(({ run }) => run));

      return { read, ended };
    }),
    listing,
    ({ read, ended }, found) =>
      selected(found, {
        ...reading,
        ledgers: read,
        over: ({ run }) => ended.has(run),
      })
  );

export const liveLedgers =
  process.env["CLANKERBOX_LIVE_LEDGERS"] ??
  path.join(
    process.env["XDG_STATE_HOME"] ?? path.join(homedir(), ".local", "state"),
    "clankerbox-live"
  );

export const namedOver: ReadonlySet<string> = new Set(
  (process.env["CLANKERBOX_LIVE_OVER"] ?? "").split(",").filter(liveRun)
);

export const listOnly = process.env["CLANKERBOX_LIVE_LIST_ONLY"] === "1";

const privateTo = (file: string, mends: string) => {
  const found = lstatSync(file);
  const mode = found.mode & 0o777;

  if (found.isSymbolicLink()) {
    throw new Error(
      `the live ledger ${file} is a symbolic link, which a ledger never is: remove it`
    );
  }

  if (found.uid !== process.getuid?.()) {
    throw new Error(
      `the live ledger ${file} is owned by uid ${found.uid}, not this user: move it aside`
    );
  }

  if ((mode & 0o077) !== 0) {
    throw new Error(
      `the live ledger ${file} has mode ${mode.toString(8)}, open to others: ${mends}`
    );
  }
};

const privateFolder = (dir: string) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  privateTo(dir, "chmod 700 it");
};

const fileOf = (dir: string, run: string) =>
  path.join(dir, `boat-${run}.ledger`);

const parsed = (file: string): Ledger => {
  const [head = "", ...lines] = readFileSync(file, "utf8").split("\n");
  const [noun, run, host, pid] = head.split(" ");

  if (noun !== "run" || !liveRun(run) || host === undefined) {
    throw new Error(
      `the live ledger ${file} names no run on its first line: read it, then delete what it lists and it`
    );
  }

  const entries = (kind: string) =>
    new Set(
      lines.flatMap((line) => {
        const [what, value] = line.split(" ");

        return what === kind && value !== undefined && value !== ""
          ? [value]
          : [];
      })
    );

  return {
    run: run ?? "",
    hostname: host,
    pid: Number(pid),
    copies: entries("copy"),
    sources: entries("source"),
  };
};

export const ledgersIn = (dir: string): readonly Ledger[] => {
  if (!existsSync(dir)) {
    return [];
  }

  privateTo(dir, "chmod 700 it");

  return readdirSync(dir)
    .filter((name) => name.startsWith("boat-") && name.endsWith(".ledger"))
    .map((name) => {
      const file = path.join(dir, name);

      privateTo(file, "chmod 600 it");

      return parsed(file);
    });
};

interface Writer {
  readonly ledgers: () => readonly Ledger[];
  readonly copy: (key: string) => void;
  readonly source: (id: string) => void;
}

export const ledgerOf = (dir: string, run: string): Writer => {
  const file = fileOf(dir, run);

  const begun = () => {
    privateFolder(dir);

    if (!existsSync(file)) {
      writeFileSync(file, `run ${run} ${hostname()} ${process.pid}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    }
  };

  const written = (line: string) => {
    begun();
    appendFileSync(file, `${line}\n`);
  };

  return {
    ledgers: () => {
      begun();

      return ledgersIn(dir);
    },
    copy: (key) => {
      written(`copy ${key}`);
    },
    source: (id) => {
      written(`source ${id}`);
    },
  };
};

export const retired = (dir: string, run: string) => {
  rmSync(fileOf(dir, run), { force: true });
};

export const retiredOver = (dir: string, selection: Selection) => {
  if (
    selection.swept.machines.length > 0 ||
    selection.swept.copies.length > 0
  ) {
    return;
  }

  for (const run of selection.over) {
    retired(dir, run);
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return !(Predicate.hasProperty(error, "code") && error.code === "ESRCH");
  }
};

interface Here {
  readonly hostname: string;
  readonly alive: (pid: number) => boolean;
}

export const thisHost: Here = { hostname: hostname(), alive };

export const over = (ledger: Ledger, from: Here): boolean =>
  ledger.hostname === from.hostname &&
  Number.isInteger(ledger.pid) &&
  ledger.pid > 0 &&
  !from.alive(ledger.pid);
