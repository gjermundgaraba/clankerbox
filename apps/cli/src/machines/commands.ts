import {
  actionsByName,
  MachineOperation,
  endTimeout,
  formatCpu,
  formatGib,
  formatMib,
  Invalid,
  outputLimit,
  timedOutExitCode,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Machine,
  Client,
  ClankerboxError,
} from "@gjermundgaraba/clankerbox-sdk";
import {
  Config,
  ConfigProvider,
  Console,
  Context,
  Duration,
  Effect,
  Option,
  Stdio,
  Stream,
  Schema,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";

import type { MutationFlags } from "../command.ts";
import {
  clientFlags,
  deleted,
  requestFor,
  Exited,
  fail,
  labelFilterFlag,
  labelFlag,
  labelled,
  machineArgument,
  mutationFlags,
  newId,
  parsed,
  parsePairs,
  printList,
  printResource,
  readStdin,
  table,
  withClient,
} from "../command.ts";
import { parseSeconds } from "../units.ts";
import { encodeMachine, machineFields, machineRows } from "./view.ts";

export const machines = Command.make(
  "machines",
  { ...clientFlags, label: labelFilterFlag },
  (flags) =>
    withClient(flags, (client) =>
      Effect.gen(function* () {
        const filter = yield* labelled(flags.label);
        const answers = yield* client.listMachines(filter);
        yield* printList(
          flags.json,
          { key: "machines", encode: encodeMachine, rows: machineRows },
          answers
        );
      })
    )
).pipe(
  Command.withDescription(
    `${actionsByName.listMachines.description} Prints each one's age.`
  )
);

export const getMachine = Command.make(
  "get",
  { ...clientFlags, machine: machineArgument },
  (flags) =>
    printResource(flags, {
      call: (client) => client.getMachine({ id: flags.machine }),
      encode: encodeMachine,
      text: (machine, now) => table(machineFields(machine, now)),
    })
).pipe(
  Command.withDescription(
    `${actionsByName.getMachine.description} Prints its state, what it was asked to be and what the host is doing about it, the error its last step failed with, its SSH login and its host key.`
  )
);

const resources = {
  cpu: Flag.Int("cpu").pipe(Flag.withDescription("Required vCPU count.")),
  memoryMiB: Flag.Int("memory-mib").pipe(
    Flag.withDescription("Required memory in MiB.")
  ),
  diskGiB: Flag.Int("disk-gib").pipe(
    Flag.withDescription("Required disk size in GiB.")
  ),
};

const encodeOperation = Schema.encodeSync(MachineOperation);

const changing = (
  flags: MutationFlags,
  call: (
    client: Client.Interface,
    requestId: string
  ) => Effect.Effect<MachineOperation, ClankerboxError>,
  text: (machine: Machine) => string
) =>
  printResource(flags, {
    call: (client) =>
      Effect.flatMap(requestFor(flags), (requestId) => call(client, requestId)),
    encode: (op) =>
      flags.noWait ? encodeOperation(op) : encodeMachine(op.machine),
    text: (op) => (flags.noWait ? op.id : text(op.machine)),
  });

export const create = Command.make(
  "create",
  {
    ...mutationFlags,
    snapshot: Flag.String("snapshot").pipe(
      Flag.withDescription(
        "Name of the published snapshot to clone (required)."
      )
    ),
    resources,
    label: labelFlag,
  },
  (flags) =>
    changing(
      flags,
      (client, requestId) =>
        Effect.flatMap(labelled(flags.label), (labels) =>
          client.createMachine({
            snapshot: flags.snapshot,
            requestId,
            ...flags.resources,
            ...labels,
          })
        ),
      newId
    )
).pipe(
  Command.withDescription(
    `${actionsByName.createMachine.description} Prints the new ID.`
  )
);

const machineState = (machine: {
  readonly id: string;
  readonly state: string;
}) => `${machine.id} ${machine.state}`;

export const start = Command.make(
  "start",
  { ...mutationFlags, machine: machineArgument },
  (flags) =>
    changing(
      flags,
      (client, requestId) =>
        client.startMachine({ requestId, id: flags.machine }),
      machineState
    )
).pipe(Command.withDescription(actionsByName.startMachine.description));

export const stop = Command.make(
  "stop",
  { ...mutationFlags, machine: machineArgument },
  (flags) =>
    changing(
      flags,
      (client, requestId) =>
        client.stopMachine({ requestId, id: flags.machine }),
      machineState
    )
).pipe(Command.withDescription(actionsByName.stopMachine.description));

const sized = (machine: Machine) =>
  `${machine.id}: ${formatCpu(machine.cpu)}, ${formatMib(machine.memoryMiB)} RAM, ${formatGib(machine.diskGiB)} disk`;

export const resize = Command.make(
  "resize",
  {
    ...mutationFlags,
    resources,
    machine: machineArgument,
  },
  (flags) =>
    changing(
      flags,
      (client, requestId) =>
        client.resizeMachine({
          requestId,
          id: flags.machine,
          ...flags.resources,
        }),
      sized
    )
).pipe(
  Command.withDescription(
    `${actionsByName.resizeMachine.description} Prints the resulting sizes.`
  )
);

export const deleteMachine = Command.make(
  "delete",
  { ...mutationFlags, machine: machineArgument },
  (flags) =>
    withClient(flags, (client) =>
      Effect.gen(function* () {
        const requestId = yield* requestFor(flags);

        const answer = yield* client.deleteMachine({
          id: flags.machine,
          requestId,
        });

        if (flags.noWait && answer !== "absent") {
          return yield* Console.log(
            flags.json ? JSON.stringify(encodeOperation(answer)) : answer.id
          );
        }

        yield* deleted(
          flags.json,
          flags.machine,
          Effect.succeed(answer === "absent" ? "absent" : "deleted")
        );
      })
    )
).pipe(
  Command.withDescription(
    `${actionsByName.deleteMachine.description} A machine that is already gone counts as deleted.`
  )
);

export class Environment extends Context.Service<
  Environment,
  ConfigProvider.ConfigProvider
>()("@gjermundgaraba/clankerbox/Environment") {}

export const environmentOf = (env?: Record<string, string>) =>
  ConfigProvider.fromEnv({
    ...(env === undefined ? {} : { env }),
    preserveEmptyStrings: true,
  });

const environment = (texts: readonly string[]) =>
  Effect.gen(function* () {
    const provider = yield* Environment;
    const pairs: Array<readonly [string, string]> = [];

    for (const text of texts) {
      if (text.includes("=")) {
        pairs.push(
          ...Object.entries((yield* parsePairs("--env", [text])) ?? {})
        );
      } else {
        const value = yield* Config.option(Config.String(text))
          .parse(provider)
          .pipe(Effect.orElseSucceed(() => Option.none<string>()));

        if (Option.isNone(value)) {
          return yield* new Invalid({
            message: `--env ${text} takes ${text}'s value from this environment, which doesn't set it`,
          });
        }

        pairs.push([text, value.value]);
      }
    }

    return pairs.length === 0 ? undefined : Object.fromEntries(pairs);
  });

export const exec = Command.make(
  "exec",
  {
    ...clientFlags,
    limit: Flag.String("timeout").pipe(
      Flag.withMetavar("DURATION"),
      Flag.withDescription(
        `End the command after this long, such as 90s or 30m, counted from when its host begins it, after a step under way on the machine, and exit ${timedOutExitCode} once its host has ended it, which the host waits for at most ${Duration.format(endTimeout)} past the limit, saying on stderr, or with --json in mayStillRun, when some of it may still run; unbounded by default.`
      ),
      Flag.optional
    ),
    user: Flag.String("user").pipe(
      Flag.withDescription("The user to run it as. Default: root."),
      Flag.optional
    ),
    env: Flag.String("env").pipe(
      Flag.withMetavar("NAME[=VALUE]"),
      Flag.withDescription(
        "An environment variable for the command, with NAME's value in this environment when no VALUE is given, as a secret should be, since a VALUE given shows in this process's arguments; repeat for more."
      ),
      Flag.atLeast(0)
    ),
    stdin: Flag.Boolean("stdin").pipe(
      Flag.withDescription(
        "Send this command's stdin, read to its end, as the command's: UTF-8 text, and anything else is refused."
      ),
      Flag.withDefault(false)
    ),
    machine: machineArgument,
    program: Argument.String("program").pipe(
      Argument.withDescription("The program to run, after `--`.")
    ),
    args: Argument.String("args").pipe(
      Argument.withDescription("Its arguments."),
      Argument.variadic()
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      const limit = yield* parsed(flags.limit, "--timeout", parseSeconds).pipe(
        Effect.catch(fail(flags.json))
      );

      const env = yield* environment(flags.env).pipe(
        Effect.catch(fail(flags.json))
      );

      const stdin = flags.stdin
        ? yield* readStdin.pipe(Effect.catch(fail(flags.json)))
        : undefined;

      const executed = yield* withClient(flags, (client) =>
        client.execMachine({
          id: flags.machine,
          argv: [flags.program, ...flags.args],
          ...(Option.isNone(flags.user) ? {} : { user: flags.user.value }),
          ...(env === undefined ? {} : { env }),
          ...(stdin === undefined ? {} : { stdin }),
          ...(Option.isNone(limit) ? {} : { timeoutSeconds: limit.value }),
        })
      );

      if (flags.json) {
        yield* Console.log(JSON.stringify(executed));
      } else {
        const stdio = yield* Stdio.Stdio;

        yield* Stream.run(
          Stream.make(new TextEncoder().encode(executed.output)),
          stdio.stdout()
        );

        if (executed.truncated) {
          yield* Console.error(
            `clankerbox: the output above is only its last ${outputLimit} characters`
          );
        }

        if (executed.mayStillRun !== undefined) {
          yield* Console.error(
            `clankerbox: the command ran past its timeout and may still run in ${flags.machine}: ${executed.mayStillRun}`
          );
        }
      }

      if (executed.exitCode !== 0) {
        return yield* new Exited({ code: executed.exitCode });
      }
    })
).pipe(
  Command.withDescription(
    `${actionsByName.execMachine.description} Prints its output and exits with its exit code.`
  )
);
