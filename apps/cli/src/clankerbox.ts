import { Invalid, version } from "@gjermundgaraba/clankerbox-sdk";
import type { actionsByName } from "@gjermundgaraba/clankerbox-sdk";
import { Console, Effect, Stdio } from "effect";
import { CliOutput, Command, Primitive } from "effect/cli";

import { jsonError } from "./command.ts";
import { endpoints, publish, unpublish } from "./endpoints.ts";
import { file } from "./files.ts";
import { forward } from "./forward.ts";
import { getHooks, hooks, saveHooks } from "./hooks.ts";
import { capacity, hosts } from "./hosts.ts";
import {
  create,
  deleteMachine,
  getMachine,
  hold,
  machines,
  resize,
  retry,
  start,
  stop,
} from "./machines/commands.ts";
import { exec } from "./machines/exec.ts";
import { runTerminalCommand, terminal } from "./machines/terminal.ts";
import { operation, lookupRequest, getOperation } from "./operations.ts";
import {
  createSnapshot,
  deleteSnapshot,
  getSnapshot,
  listSnapshots,
  snapshot,
} from "./snapshots.ts";

export const actionCommands = {
  listMachines: machines,
  getMachine,
  createMachine: create,
  publishEndpoint: publish,
  listEndpoints: endpoints,
  unpublishEndpoint: unpublish,
  holdMachine: hold,
  promoteTerminalHold: runTerminalCommand,
  renewHold: hold,
  releaseHold: hold,
  startMachine: start,
  retryMachine: retry,
  stopMachine: stop,
  resizeMachine: resize,
  deleteMachine,
  createSnapshot,
  getOperation,
  lookupRequest,
  getHooks,
  saveHooks,
  listSnapshots,
  getSnapshot,
  deleteSnapshot,
  listHosts: hosts,
  getCapacity: capacity,
} satisfies Record<keyof typeof actionsByName, Command.Command.Any>;

export const clankerbox = Command.make("clankerbox").pipe(
  Command.withDescription("Run machines for coding agents."),
  Command.withSubcommands([
    hosts,
    capacity,
    machines,
    getMachine,
    operation,
    snapshot,
    hooks,
    create,
    hold,
    start,
    retry,
    stop,
    resize,
    deleteMachine,
    exec,
    terminal,
    file,
    forward,
    publish,
    endpoints,
    unpublish,
  ])
);

const run = Command.runWith(clankerbox, { version });

const wantsJson = (args: readonly string[]) => {
  for (const [index, arg] of args.entries()) {
    if (arg === "--") {
      break;
    }

    if (arg === "--json" || arg.startsWith("--json=")) {
      const standalone = arg === "--json";
      const value = standalone ? args[index + 1] : arg.slice("--json=".length);

      return Primitive.Boolean.parse(value ?? "").pipe(
        Effect.orElseSucceed(() => standalone)
      );
    }
  }

  return Effect.succeed(false);
};

const invalidInvocation = ({
  errors,
}: CliOutput.Presenter.InvalidInvocation) => {
  const invalid = errors.find((error) => error._tag === "InvalidValue");

  return new Invalid({
    message: invalid
      ? `Invalid value for ${invalid.kind === "flag" ? "--" : ""}${invalid.option}`
      : "Invalid command arguments. See --help for usage.",
  });
};

export const dispatch = (args: readonly string[]) =>
  Effect.flatMap(wantsJson(args), (json) =>
    json
      ? run(args).pipe(
          Effect.provideService(CliOutput.Presenter, {
            present: (event) =>
              event._tag === "InvalidInvocation"
                ? Console.log(jsonError(invalidInvocation(event)))
                : CliOutput.defaultPresenter.present(event),
          })
        )
      : run(args)
  );

export const main = Stdio.Stdio.use(({ args }) =>
  Effect.flatMap(args, dispatch)
);
