import {
  actionsByName,
  MachineOperation,
  formatCpu,
  formatGib,
  formatMib,
} from "@gjermundgaraba/clankerbox-sdk";
import type {
  Machine,
  Client,
  ClankerboxError,
} from "@gjermundgaraba/clankerbox-sdk";
import { Console, Effect, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";

import type { MutationFlags } from "../command.ts";
import {
  clientFlags,
  deleted,
  labelFilterFlag,
  labelFlag,
  labelled,
  machineArgument,
  mutationFlags,
  newId,
  print,
  printList,
  printResource,
  requestFlags,
  requestFor,
  table,
  withClient,
} from "../command.ts";
import { envFlag, operationEnv } from "../environment.ts";
import {
  encodeMachine,
  machineFields,
  machineRows,
  startupText,
} from "./view.ts";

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
    `${actionsByName.getMachine.description} Prints its current and desired state, project startup, what the host is doing and any error from its last step.`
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

const warnNotReady = (json: boolean, machine: Machine) =>
  !json && machine.state === "running" && machine.startup?._tag === "notReady"
    ? Console.error(startupText(machine))
    : Effect.void;

const changing = <R>(
  flags: MutationFlags,
  call: (
    client: Client.Interface,
    requestId: string
  ) => Effect.Effect<MachineOperation, ClankerboxError, R>,
  text: (machine: Machine) => string
) =>
  printResource(flags, {
    call: (client) =>
      Effect.gen(function* () {
        const op = yield* call(client, yield* requestFor(flags));

        if (op.status === "succeeded") {
          yield* warnNotReady(flags.json, op.machine);
        }

        return op;
      }),
    encode: (op) =>
      flags.noWait ? encodeOperation(op) : encodeMachine(op.machine),
    text: (op) => (flags.noWait ? op.id : text(op.machine)),
  });

export const create = Command.make(
  "create",
  {
    ...mutationFlags,
    env: envFlag,
    snapshot: Flag.String("snapshot").pipe(
      Flag.withDescription(
        "Name of the published snapshot to clone (required)."
      )
    ),
    hooks: Flag.String("hooks").pipe(
      Flag.withDescription(
        "Keep this hook set name for the life of the machine. Each boot selects the current startup and shutdown commands."
      ),
      Flag.optional
    ),
    resources,
    label: labelFlag,
  },
  (flags) =>
    changing(
      flags,
      (client, requestId) =>
        Effect.gen(function* () {
          const labels = yield* labelled(flags.label);
          const env = yield* operationEnv(flags.env);

          return yield* client.createMachine({
            snapshot: flags.snapshot,
            ...(Option.isSome(flags.hooks) ? { hooks: flags.hooks.value } : {}),
            requestId,
            ...flags.resources,
            ...labels,
            ...env,
          });
        }),
      newId
    )
).pipe(
  Command.withDescription(
    `${actionsByName.createMachine.description} Prints the new ID.`
  )
);

export const hold = Command.make(
  "hold",
  { ...requestFlags, env: envFlag, machine: machineArgument },
  (flags) =>
    withClient(flags, (client) =>
      Effect.gen(function* () {
        const env = yield* operationEnv(flags.env);
        const requestId = yield* requestFor(flags);

        return yield* client.withMachine(
          { id: flags.machine, requestId, ...env },
          (machine) =>
            Effect.gen(function* () {
              yield* warnNotReady(flags.json, machine);
              yield* print(
                flags.json,
                () => encodeMachine(machine),
                () => machine.id
              );

              return yield* Effect.never;
            })
        );
      })
    )
).pipe(
  Command.withDescription(
    "Start the machine if needed, print its ID and hold it until Ctrl-C. Only a start has a request to look up."
  )
);

const changeState = (verb: "start" | "retry" | "stop") => {
  const action = `${verb}Machine` as const;

  return Command.make(
    verb,
    { ...mutationFlags, env: envFlag, machine: machineArgument },
    (flags) =>
      changing(
        flags,
        (client, requestId) =>
          Effect.flatMap(operationEnv(flags.env), (env) =>
            client[action]({ requestId, id: flags.machine, ...env })
          ),
        (machine) => `${machine.id} ${machine.state}`
      )
  ).pipe(Command.withDescription(actionsByName[action].description));
};

export const start = changeState("start");
export const retry = changeState("retry");
export const stop = changeState("stop");

const sized = (machine: Machine) =>
  `${machine.id}: ${formatCpu(machine.cpu)}, ${formatMib(machine.memoryMiB)} RAM, ${formatGib(machine.diskGiB)} disk`;

export const resize = Command.make(
  "resize",
  {
    ...mutationFlags,
    env: envFlag,
    resources,
    machine: machineArgument,
  },
  (flags) =>
    changing(
      flags,
      (client, requestId) =>
        Effect.flatMap(operationEnv(flags.env), (env) =>
          client.resizeMachine({
            requestId,
            id: flags.machine,
            ...flags.resources,
            ...env,
          })
        ),
      sized
    )
).pipe(
  Command.withDescription(
    `${actionsByName.resizeMachine.description} Prints the resulting sizes.`
  )
);

export const deleteMachine = Command.make(
  "delete",
  { ...mutationFlags, env: envFlag, machine: machineArgument },
  (flags) =>
    withClient(flags, (client) =>
      Effect.gen(function* () {
        const requestId = yield* requestFor(flags);

        const answer = yield* client.deleteMachine({
          ...(yield* operationEnv(flags.env)),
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
