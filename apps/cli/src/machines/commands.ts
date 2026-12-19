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
  requestFor,
  labelFilterFlag,
  labelFlag,
  labelled,
  machineArgument,
  mutationFlags,
  newId,
  printList,
  printResource,
  table,
  withClient,
} from "../command.ts";
import { envFlag, operationEnv } from "../environment.ts";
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
    `${actionsByName.getMachine.description} Prints its current and desired state, what the host is doing and any error from its last step.`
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
    hooks: Flag.String("hooks").pipe(
      Flag.withDescription(
        "Keep this hook set name for the life of the machine. Each boot selects the current commands for shutdown."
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
        Effect.flatMap(labelled(flags.label), (labels) =>
          client.createMachine({
            snapshot: flags.snapshot,
            ...(Option.isSome(flags.hooks) ? { hooks: flags.hooks.value } : {}),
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
  { ...mutationFlags, env: envFlag, machine: machineArgument },
  (flags) =>
    changing(
      flags,
      (client, requestId) =>
        Effect.flatMap(operationEnv(flags.env), (env) =>
          client.stopMachine({ requestId, id: flags.machine, ...env })
        ),
      machineState
    )
).pipe(Command.withDescription(actionsByName.stopMachine.description));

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
