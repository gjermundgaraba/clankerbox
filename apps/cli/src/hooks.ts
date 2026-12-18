import {
  actionsByName,
  HookCommands,
  Hooks,
  SavedHooks,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Schema } from "effect";
import { Argument, Command } from "effect/cli";

import {
  clientFlags,
  printResource,
  requestFlags,
  requestFor,
} from "./command.ts";
import { namedFile } from "./named-file.ts";

const readHooks = namedFile("hook set", HookCommands);

export const saveHooks = Command.make(
  "save",
  {
    ...requestFlags,
    file: Argument.String("file").pipe(
      Argument.withDescription(
        "A YAML file named for the set, such as api.yaml. Set any of initialize, start, ready, beforeStop and beforeDelete, for example start: {argv: [service-up], timeoutSeconds: 30}. Use {} to clear the set."
      )
    ),
  },
  (flags) =>
    printResource(flags, {
      call: (client) =>
        Effect.gen(function* () {
          const { name, fields } = yield* readHooks(flags.file);
          const requestId = yield* requestFor(flags);

          return yield* client.saveHooks({ name, ...fields, requestId });
        }),
      encode: Schema.encodeSync(SavedHooks),
      text: ({ savedHooks }) => savedHooks,
    })
).pipe(Command.withDescription(actionsByName.saveHooks.description));

export const getHooks = Command.make(
  "get",
  { ...clientFlags, name: Argument.String("name") },
  (flags) =>
    printResource(flags, {
      call: (client) => client.getHooks({ id: flags.name }),
      encode: Schema.encodeSync(Hooks),
      text: (answer) => JSON.stringify(answer, null, 2),
    })
).pipe(Command.withDescription(actionsByName.getHooks.description));

export const hooks = Command.make("hooks").pipe(
  Command.withDescription(
    "Save and inspect named hook sets. Machines select commands at boot but do not run them yet."
  ),
  Command.withSubcommands([saveHooks, getHooks])
);
