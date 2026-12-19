import {
  actionsByName,
  OperationResult,
  RequestId,
} from "@gjermundgaraba/clankerbox-sdk";
import { Schema } from "effect";
import { Argument, Command } from "effect/cli";

import {
  clientFlags,
  mutationFlags,
  printResource,
  refusalText,
  table,
} from "./command.ts";
import { startupText } from "./machines/view.ts";

const operationView = {
  encode: Schema.encodeSync(OperationResult),
  text: (op: OperationResult) =>
    table([
      ["ID", op.id],
      ...("machine" in op
        ? [
            ["MACHINE", op.machine.id],
            ["COMMAND", op.command],
            ["PHASE", op.machine.phase],
            ...(op.machine.hooks === undefined
              ? []
              : [["HOOKS", op.machine.hooks]]),
            ["STARTUP", startupText(op.machine)],
          ]
        : [
            ["SNAPSHOT", op.name],
            ["STEP", op.step],
            ...(op.status === "building"
              ? []
              : [["CLEANUP", op.cleanupPending ? "pending" : "done"]]),
          ]),
      ["STATUS", op.status],
      ...(op.transfer === undefined
        ? []
        : [
            [
              "TRANSFER",
              [
                op.transfer.phase,
                op.transfer.done,
                "/",
                op.transfer.total,
                "bytes",
              ].join(" "),
            ],
          ]),
      ...(op.error === undefined ? [] : [["ERROR", op.error.message]]),
    ]),
};

const operationId = Argument.String("id").pipe(
  Argument.withDescription(
    "The operation ID from a snapshot build or machine change."
  )
);

export const getOperation = Command.make(
  "get",
  { ...clientFlags, id: operationId },
  (flags) =>
    printResource(flags, {
      call: (client) => client.getOperation({ id: flags.id }),
      ...operationView,
    })
).pipe(Command.withDescription(actionsByName.getOperation.description));

export const lookupRequest = Command.make(
  "lookup",
  {
    ...clientFlags,
    requestId: Argument.String("request-id").pipe(
      Argument.withSchema(RequestId)
    ),
  },
  (flags) =>
    printResource(flags, {
      call: (client) => client.lookupRequest({ requestId: flags.requestId }),
      encode: Schema.encodeSync(actionsByName.lookupRequest.success),
      text: (answer) => {
        if ("refused" in answer) {
          return refusalText(answer.refused);
        }

        return "savedHooks" in answer
          ? table([["SAVED HOOKS", answer.savedHooks]])
          : operationView.text(answer);
      },
    })
).pipe(Command.withDescription(actionsByName.lookupRequest.description));

const follow = Command.make(
  "follow",
  {
    ...clientFlags,
    timeout: mutationFlags.timeout,
    id: operationId,
  },
  (flags) =>
    printResource(flags, {
      call: (client) => client.followOperation({ id: flags.id }),
      ...operationView,
    })
).pipe(Command.withDescription("Wait for completion by operation ID."));

export const operation = Command.make("operation").pipe(
  Command.withDescription(
    "Look up a request or follow a machine change or snapshot build."
  ),
  Command.withSubcommands([getOperation, lookupRequest, follow])
);
