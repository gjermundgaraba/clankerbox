import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

interface Break {
  readonly name: string;
  readonly config:
    | "TwoClients.cfg"
    | "MachineAnswers.cfg"
    | "Drifting.cfg"
    | "Startup.cfg"
    | "Holds.cfg"
    | "IdleStop.cfg"
    | "IdleWake.cfg";
  readonly file: string;
  readonly edits: ReadonlyArray<readonly [find: string, put: string]>;
  readonly violated: string;
}

const root = path.resolve(import.meta.dirname, "../../../..");

const skill = ".agents/skills/verify-machine-answers";

const chart = "apps/server/src/machine-chart.ts";

const answers = `${skill}/model/MachineAnswers.tla`;

const holds = `${skill}/model/Holds.tla`;

const idle = `${skill}/model/IdleStop.tla`;

const wake = `${skill}/model/IdleWake.tla`;

const copied = [
  "apps/server/src/chart.ts",
  chart,
  "apps/server/tests/chart-rows.ts",
  "apps/server/tests/resources.ts",
  answers,
  holds,
  idle,
  wake,
  `${skill}/model/Holds.cfg`,
  `${skill}/model/IdleStop.cfg`,
  `${skill}/model/IdleWake.cfg`,
  `${skill}/model/MachineAnswers.cfg`,
  `${skill}/model/TwoClients.cfg`,
  `${skill}/model/Drifting.cfg`,
  `${skill}/model/Startup.cfg`,
  `${skill}/scripts/export-chart.ts`,
];

const modelBreak =
  (file: string, config: Break["config"]) =>
  (name: string, find: string, put: string, violated: string): Break => ({
    name,
    config,
    file,
    edits: [[find, put]],
    violated,
  });

const holdBreak = modelBreak(holds, "Holds.cfg");

const idleBreak = modelBreak(idle, "IdleStop.cfg");

const wakeBreak = modelBreak(wake, "IdleWake.cfg");

const breaks: readonly Break[] = [
  modelBreak(answers, "IdleStop.cfg")(
    "restricted-success",
    ` \\/ (Phase(r) = "settled" /\\ r.err)`,
    "",
    "Guarded"
  ),
  modelBreak(chart, "Startup.cfg")(
    "restricted-launch",
    `seen === "restricted" &&`,
    `seen === "restricted" && startup === undefined &&`,
    "Guarded"
  ),
  modelBreak(chart, "IdleStop.cfg")(
    "restricted-stuck",
    `if (seen === "unknown")`,
    `if (seen === "unknown" || (seen === "restricted" && desired === "stopped"))`,
    "Guarded"
  ),
  holdBreak(
    "restricted-ready",
    `~row.err /\\ seen = "running"`,
    `~row.err /\\ seen \\in {"running", "restricted"}`,
    "ViewTrue"
  ),
  holdBreak(
    "restricted-unknown",
    `sample.seen = "unknown"`,
    `sample.seen \\in {"unknown", "restricted"}`,
    "ForceOnly"
  ),
  idleBreak(
    "idle-early",
    `due = 0 /\\ Live = {}`,
    `due \\in 0..1 /\\ Live = {}`,
    "IdleOnly"
  ),
  idleBreak(
    "idle-through-command",
    `due = 0 /\\ Live = {}`,
    `due \\in {0, Unscheduled} /\\ Renewable = {}`,
    "IdleOnly"
  ),
  idleBreak(
    "idle-force",
    `!.d = d, !.pc = "wait"`,
    `!.d = d, !.pc = "wait", !.force = d = "stopped"`,
    "IdleOnly"
  ),
  idleBreak(
    "idle-overlap",
    `planeUp /\\ AtRest`,
    `planeUp`,
    "OneCommand"
  ),
  idleBreak(
    "idle-ignore-renewal",
    `IF commands' # {} THEN Unscheduled`,
    `IF i \\in Renewable /\\ i \\in Renewable' THEN due ELSE IF commands' # {} THEN Unscheduled`,
    "Countdown"
  ),
  idleBreak(
    "idle-forgotten",
    `planeUp /\\ AtRest`,
    `planeUp /\\ crashes = 0 /\\ AtRest`,
    "IdleAdmitted"
  ),
  {
    name: "idle-missed-wake",
    config: "IdleStop.cfg",
    file: holds,
    edits: [[`WF_vars(Send)`, `WF_vars(Send /\\ crashes = 0)`]],
    violated: "IdleCompleted",
  },
  wakeBreak(
    "noop-keeps-idle",
    `{"wait", "ready"}`,
    `{"wait"}`,
    "IdleOrigin"
  ),
  wakeBreak(
    "refusal-clears-idle",
    `{"wait", "ready"}`,
    `{"wait", "ready", "done"}`,
    "IdleOrigin"
  ),
  wakeBreak(
    "wake-after-manual",
    `idleStopped /\\ row.desired`,
    `row.desired`,
    "IdleAdmission"
  ),
  wakeBreak(
    "wake-after-failure",
    ` /\\ row.state = "made.settled"`,
    "",
    "IdleAdmission"
  ),
  holdBreak(
    "unguarded-delete",
    `~force /\\ (Live # {} \\/ checking)`,
    `~force /\\ checking`,
    "ForceOnly"
  ),
  holdBreak(
    "held-stop-waits",
    `(Live # {} \\/ checking)`,
    `Live # {}`,
    "ForceOnly"
  ),
  holdBreak(
    "force-keeps-token",
    `IF i \\in Live THEN "ended"`,
    `IF i = 1 /\\ i \\in Live THEN "ended"`,
    "ForceOnly"
  ),
  holdBreak(
    "noop-revokes",
    `q.force /\\ ~noop`,
    `q.force`,
    "ForceOnly"
  ),
  holdBreak(
    "force-overlap",
    `ELSE IF Busy \\/`,
    `ELSE IF (Busy /\\ (~force \\/ Pending = {})) \\/`,
    "OneCommand"
  ),
  holdBreak(
    "renew-after-revoke",
    `planeUp /\\ i \\in Renewable`,
    `planeUp /\\ (i \\in Renewable \\/ (holds[i] = "ended" /\\ requests[Creator].force /\\ requests[Creator].res = "error"))`,
    "NoResurrection"
  ),
  holdBreak(
    "revoked-wake",
    `k \\notin Renewable`,
    `Renewable = {}`,
    "ConditionalWake"
  ),
  holdBreak(
    "busy-promotion",
    `Admit /\\ i \\in Renewable`,
    `planeUp /\\ i \\in Renewable`,
    "Conversion"
  ),
  holdBreak(
    "revoked-promotion",
    `Admit /\\ i \\in Renewable`,
    `Admit /\\ (i \\in Renewable \\/ (holds[i] = "ended" /\\ requests[Creator].force))`,
    "Conversion"
  ),
  holdBreak(
    "consumed-wake",
    `k \\notin Renewable`,
    `k \\notin Live`,
    "ConditionalWake"
  ),
  holdBreak(
    "promotion-gap",
    `commands' = commands \\cup {i}`,
    `UNCHANGED commands`,
    "CommandRows"
  ),
  holdBreak(
    "release-command",
    `UNCHANGED commands`,
    `commands' = commands \\ {i}`,
    "CommandRows"
  ),
  holdBreak(
    "exit-clears-all",
    `commands' = commands \\ {i}`,
    `commands' = {}`,
    "CommandRows"
  ),
  holdBreak(
    "force-keeps-command",
    `commands' = {}`,
    `UNCHANGED commands`,
    "CommandRows"
  ),
  holdBreak(
    "passive-stop-command",
    `read.seen \\in {"running", "restricted"} /\\ Live # {}`,
    `read.seen \\in {"running", "restricted"} /\\ Renewable # {}`,
    "NoHeldLease"
  ),
  holdBreak(
    "replay-refusal",
    `IF requests[k].pc # "idle"`,
    `IF requests[k].pc # "idle" /\\ ~(requests[k].res = "held" /\\ Live = {} /\\ ~Busy)`,
    "Frozen"
  ),
  holdBreak(
    "overwrite-winner",
    `IF requests[k].pc # "idle"`,
    `IF requests[k].pc # "idle" /\\ ~checking`,
    "Frozen"
  ),
  holdBreak(
    "passive-stop-held",
    `read.seen \\in {"running", "restricted"} /\\ Live # {}`,
    `read.seen \\in {"running", "restricted"} /\\ FALSE`,
    "NoHeldLease"
  ),
  holdBreak(
    "stale-passive",
    `IF readAt # revision`,
    `IF read.state # row.state`,
    "Fresh"
  ),
  holdBreak(
    "stale-probe",
    `sample.at # revision`,
    `sample.at # revision /\\ sample.seen # "running"`,
    "Fresh"
  ),
  holdBreak(
    "missing-denied",
    `seen = "missing" THEN "lost"`,
    `seen = "missing" /\\ ~row.err THEN "lost"`,
    "ViewTrue"
  ),
  holdBreak(
    "reverse-settled",
    `THEN "failed" ELSE Phase(row)`,
    `THEN "settled" ELSE Phase(row)`,
    "ViewTrue"
  ),
  holdBreak(
    "ignore-reverse",
    `read.seen \\in {"running", "restricted"} /\\ Live # {}`,
    `read.seen \\in {"running", "restricted"}`,
    "Corrected"
  ),
  holdBreak(
    "guess-stopped",
    `sample.seen = "unknown" THEN Refuse(k, q, "checkFailed")`,
    `sample.seen = "unknown" THEN Accept(k, q, TRUE)`,
    "StrictSuccess"
  ),
  holdBreak(
    "force-through-unknown",
    `sample.seen = "unknown" THEN Refuse(k, q, "checkFailed")`,
    `sample.seen = "unknown" /\\ ~force THEN Refuse(k, q, "checkFailed")`,
    "ForceOnly"
  ),
  {
    name: "ask-keeps-rest",
    config: "TwoClients.cfg",
    file: chart,
    edits: [
      [
        `      target:
        event.desired === "running"
          ? "#machine.made.checkingStart"
          : "#machine.made.observing",`,
        "",
      ],
    ],
    violated: "RestTrue",
  },
  {
    name: "start-rests",
    config: "TwoClients.cfg",
    file: chart,
    edits: [
      [
        `      target: "#machine.made.observing",
      context: {
        ...told(context, event),
        ...(event.status === "done" ? done : {}),`,
        `      target:
        event.status === "done" && done.prepared
          ? "#machine.made.settled"
          : "#machine.made.observing",
      context: {
        ...told(context, event),
        ...(event.status === "done" ? done : {}),`,
      ],
    ],
    violated: "RestConfirmed",
  },
  {
    name: "prepared-make-rests",
    config: "TwoClients.cfg",
    file: chart,
    edits: [
      [
        `                    target: "#machine.made.observing",
                    context: {
                      ...told(context, event),
                      prepared: event.outcome.prepared === true,`,
        `                    target:
                      event.outcome.prepared === true
                        ? "#machine.made.settled"
                        : "#machine.made.observing",
                    context: {
                      ...told(context, event),
                      prepared: event.outcome.prepared === true,`,
      ],
    ],
    violated: "RestConfirmed",
  },
  {
    name: "skip-undo",
    config: "MachineAnswers.cfg",
    file: chart,
    edits: [
      [
        `                : {
                    target: "#machine.undoing.due",
                    context: { ...told(context, event), error: event.error },`,
        `                : {
                    target: "#machine.undone",
                    context: { ...told(context, event), error: event.error },`,
      ],
    ],
    violated: "Tombstoned",
  },
  {
    name: "silent-failure",
    config: "MachineAnswers.cfg",
    file: chart,
    edits: [
      [
        `        context: { ...told(context, event), error: event.error },
      } as const;`,
        `        context: told(context, event),
      } as const;`,
      ],
    ],
    violated: "FailedSays",
  },
  {
    name: "read-fails-rests",
    config: "MachineAnswers.cfg",
    file: chart,
    edits: [
      [
        `    if (seen === "unknown") {
      return;
    }`,
        `    if (seen === "unknown") {
      return { target: "#machine.made.settled" } as const;
    }`,
      ],
    ],
    violated: "RestConfirmed",
  },
  {
    name: "report-enters-step",
    config: "TwoClients.cfg",
    file: chart,
    edits: [
      [
        `                    target: "#machine.made.observing",
                    context: {
                      ...told(context, event),
                      prepared: event.outcome.prepared === true,`,
        `                    target: "#machine.made.stepping.starting",
                    context: {
                      ...told(context, event),
                      prepared: event.outcome.prepared === true,`,
      ],
    ],
    violated: "OpIsState",
  },
  modelBreak(chart, "Holds.cfg")(
    "stop-keeps-prepared",
    `context: { prepared: false },`,
    `context: {},`,
    "RepairRequired"
  ),
  modelBreak(chart, "Holds.cfg")(
    "drift-keeps-prepared",
    `prepared: false,
          unasked:`,
    `unasked:`,
    "RepairRequired"
  ),
  {
    name: "repair-wakes",
    config: "Drifting.cfg",
    file: answers,
    edits: [[` \\/ (k = "repair" /\\ vm = "stopped")`, ""]],
    violated: "AuthorizedWake",
  },
  {
    name: "replay-startup",
    config: "Startup.cfg",
    file: chart,
    edits: [
      [
        `from === "observing" && startup.reason === undefined`,
        `from === "observing"`,
      ],
    ],
    violated: "OnePass",
  },
  {
    name: "lost-startup-succeeds",
    config: "Startup.cfg",
    file: chart,
    edits: [
      [
        `if (event.type === "reported" && event.status === "done") {`,
        `if (event.type === "lost" || event.status === "done") {`,
      ],
    ],
    violated: "Checkpoint",
  },
  {
    name: "stale-retry",
    config: "Startup.cfg",
    file: answers,
    edits: [[`IF read.state = row.state THEN "read:"`, `IF TRUE THEN "read:"`]],
    violated: "Checkpoint",
  },
  {
    name: "late-original-wins",
    config: "Startup.cfg",
    file: answers,
    edits: [
      [
        `IF m.boot = hostBoot /\\ m.id > highestSeqThisBoot`,
        `IF m.boot = hostBoot /\\ (m.id > highestSeqThisBoot
              \\/ (m.kind = "startup" /\\ m.id = hostOperation.id /\\ hostOperation.kind = "inputsLost"))`,
      ],
    ],
    violated: "FirstDelivery",
  },
  {
    name: "no-fence",
    config: "TwoClients.cfg",
    file: answers,
    edits: [
      [
        `       /\\ IF m.boot = hostBoot /\\ m.id > highestSeqThisBoot
          THEN /\\ highestSeqThisBoot' = m.id`,
        `       /\\ IF TRUE
          THEN /\\ highestSeqThisBoot' = m.id`,
      ],
      [
        `       /\\ m.boot = hostBoot /\\ m.id > highestSeqThisBoot
       /\\ highestSeqThisBoot' = m.id`,
        `       /\\ highestSeqThisBoot' = m.id`,
      ],
    ],
    violated: "OnceOnly",
  },
  {
    name: "answers-unrested",
    config: "TwoClients.cfg",
    file: answers,
    edits: [
      [
        `IF r.state # "absent" /\\ Phase(r) \\notin Resting`,
        `IF FALSE`,
      ],
    ],
    violated: "AnswerTrue",
  },
  {
    name: "allow-overlap",
    config: "TwoClients.cfg",
    file: answers,
    edits: [
      [
        `ELSE IF Pending # {} \\/ Phase(row) \\notin Resting`,
        `ELSE IF FALSE`,
      ],
    ],
    violated: "OneCommand",
  },
  {
    name: "make-never-given-up",
    config: "MachineAnswers.cfg",
    file: answers,
    edits: [
      [
        `        \\/ /\\ ~held
           /\\ hostBoot # row.op.boot`,
        `        \\/ /\\ ~held /\\ row.op.kind # "make"
           /\\ hostBoot # row.op.boot`,
      ],
    ],
    violated: "deadlock",
  },
  {
    name: "restart-unnoticed",
    config: "MachineAnswers.cfg",
    file: answers,
    edits: [
      [
        `/\\ hostBoot # row.op.boot \\/ (id > highestSeqThisBoot /\\ ~CanSend(row))`,
        `/\\ id > highestSeqThisBoot /\\ ~CanSend(row)`,
      ],
    ],
    violated: "AllAnswered",
  },
  {
    name: "no-sweep",
    config: "Drifting.cfg",
    file: answers,
    edits: [
      [
        `AdapterTombstoneSweep ==
  /\\ hostKeepsTombstone`,
        `AdapterTombstoneSweep ==
  /\\ FALSE /\\ hostKeepsTombstone`,
      ],
    ],
    violated: "EventuallyNoOrphan",
  },
  {
    name: "sweep-untombstoned",
    config: "TwoClients.cfg",
    file: answers,
    edits: [
      [
        `AdapterTombstoneSweep ==
  /\\ hostKeepsTombstone /\\ vm # "missing"`,
        `AdapterTombstoneSweep ==
  /\\ vm # "missing"`,
      ],
    ],
    violated: "RestTrue",
  },
  {
    name: "tomb-if-found",
    config: "Drifting.cfg",
    file: answers,
    edits: [
      [
        `/\\ hostKeepsTombstone' = (hostKeepsTombstone \\/ hostOperation.kind = "remove")`,
        `/\\ hostKeepsTombstone' = (hostKeepsTombstone \\/ (hostOperation.kind = "remove" /\\ vm # "missing"))`,
      ],
    ],
    violated: "Tombstoned",
  },
  {
    name: "tomb-in-memory",
    config: "Drifting.cfg",
    file: answers,
    edits: [
      [
        `  /\\ highestSeqThisBoot' = 0
  /\\ hostOperation' = NoRun`,
        `  /\\ highestSeqThisBoot' = 0
  /\\ hostOperation' = NoRun
  /\\ hostKeepsTombstone' = FALSE`,
      ],
      [
        `                 hostReachable, vm, deliveries, vmChangesPerOp,
                 hostKeepsTombstone, requests, nextOp>>
  /\\ UNCHANGED <<faults, crashes, partitions, drops, drift>>`,
        `                 hostReachable, vm, deliveries, vmChangesPerOp,
                 requests, nextOp>>
  /\\ UNCHANGED <<faults, crashes, partitions, drops, drift>>`,
      ],
    ],
    violated: "Tombstoned",
  },
  {
    name: "drift-ignored",
    config: "Drifting.cfg",
    file: answers,
    edits: [
      [
        `read' = [state |-> row.state, seen |-> v]`,
        `read' = [state |-> row.state,
                  seen |-> IF Phase(row) = "settled" THEN row.desired ELSE v]`,
      ],
    ],
    violated: "RunsWhenWanted",
  },
  {
    name: "repeated-ask-rests",
    config: "Drifting.cfg",
    file: chart,
    edits: [
      [
        `  ask: ({ event }: On<"ask">) =>`,
        `  ask: ({ context, event }: On<"ask">) =>
    event.desired === context.desired ? {} :`,
      ],
    ],
    violated: "AnswerTrue",
  },
  {
    name: "drift-rests",
    config: "Drifting.cfg",
    file: chart,
    edits: [
      [
        `        target: "#machine.made.failed",
        context: {
          prepared: false,
          unasked:`,
        `        target: "#machine.made.settled",
        context: {
          prepared: false,
          unasked:`,
      ],
    ],
    violated: "RestTrue",
  },
];

const broken = (text: string, { name, edits }: Break) => {
  let mutated = text;

  for (const [find, put] of edits) {
    if (!mutated.includes(find)) {
      throw new Error(`${name} can't find what it breaks:\n${find}`);
    }

    mutated = mutated.replace(find, put);
  }

  return mutated;
};

const verdicts = new Map<number | null, string>([
  [0, "nothing"],
  [11, "deadlock"],
]);

const verdictOf = (status: number | null, output: string) => {
  const violated =
    /(?:Invariant|Temporal property|Action property) (?<name>\w+) (?:is|was) violated/u.exec(
      output
    )?.groups;

  return violated?.["name"] ?? verdicts.get(status) ?? "broken";
};

const run = (taken: Break) => {
  const tree = mkdtempSync(path.join(tmpdir(), `${taken.name}.`));

  for (const file of copied) {
    cpSync(path.join(root, file), path.join(tree, file));
  }

  for (const dependency of ["apps/server/node_modules", "packages"]) {
    symlinkSync(path.join(root, dependency), path.join(tree, dependency));
  }

  writeFileSync(
    path.join(tree, taken.file),
    broken(readFileSync(path.join(root, taken.file), "utf8"), taken)
  );

  const model = path.join(tree, skill, "model");

  const exported = spawnSync(
    process.execPath,
    [
      path.join(tree, skill, "scripts/export-chart.ts"),
      path.join(model, "Chart.tla"),
    ],
    { encoding: "utf8" }
  );

  if (exported.status !== 0) {
    throw new Error(`${taken.name} doesn't export:\n${exported.stderr}`);
  }

  const checked = spawnSync(
    path.join(root, skill, "scripts/tlc.sh"),
    [model, taken.config],
    { stdio: ["ignore", "ignore", "inherit"] }
  );

  const output = readFileSync(path.join(model, "tlc.out"), "utf8");

  rmSync(tree, { recursive: true });

  return verdictOf(checked.status, output);
};

const asked = process.argv.slice(2);

const chosen = breaks.filter(
  ({ name }) => asked.length === 0 || asked.includes(name)
);

const unknown = asked.filter((key) => !chosen.some(({ name }) => name === key));

if (chosen.length === 0 || unknown.length > 0) {
  throw new Error(`No such break: ${JSON.stringify(unknown)}`);
}

const missed = chosen.filter((taken) => {
  const verdict = run(taken);

  process.stdout.write(
    `${taken.name}: ${verdict}${verdict === taken.violated ? "" : `, not ${taken.violated}`}\n`
  );

  return verdict !== taken.violated;
});

process.exitCode = missed.length === 0 ? 0 : 1;
