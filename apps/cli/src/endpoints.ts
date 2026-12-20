import {
  actionsByName,
  Endpoint,
  EndpointId,
  ListedEndpoint,
  Name,
  Port,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Schema } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";

import {
  clientFlags,
  machineArgument,
  printList,
  printResource,
  withClient,
} from "./command.ts";

const machine = machineArgument.pipe(Argument.withSchema(Name));

const address = (endpoint: ListedEndpoint): string => {
  if ("disabled" in endpoint) {
    return endpoint.mode === "tcp"
      ? `disabled (port ${endpoint.port})`
      : "disabled";
  }

  return endpoint.mode === "tcp"
    ? `${endpoint.host}:${endpoint.port}`
    : endpoint.url;
};

const chooseMode = "Choose exactly one of --tcp and --http.";

export const publish = Command.make(
  "publish",
  {
    ...clientFlags,
    machine,
    guestPort: Argument.Int("guestport").pipe(Argument.withSchema(Port)),
    tcp: Flag.Boolean("tcp").pipe(
      Flag.withDescription("Publish a TCP host and port."),
      Flag.withDefault(false)
    ),
    http: Flag.Boolean("http").pipe(
      Flag.withDescription("Publish an HTTPS URL for a plain HTTP service."),
      Flag.withDefault(false)
    ),
  },
  (flags) =>
    printResource(flags, {
      call: (client) =>
        client.publishEndpoint({
          id: flags.machine,
          guestPort: flags.guestPort,
          mode: flags.tcp ? "tcp" : "http",
        }),
      encode: Schema.encodeSync(Endpoint),
      text: address,
    })
).pipe(
  Command.withDescription(
    `${actionsByName.publishEndpoint.description} ${chooseMode}`
  ),
  Command.validate(({ tcp, http }) =>
    tcp === http
      ? Effect.fail(new CliError.ValidationError({ message: chooseMode }))
      : Effect.void
  )
);

const listing = {
  key: "endpoints",
  encode: Schema.encodeSync(ListedEndpoint),
  rows: (answers: readonly ListedEndpoint[]) => [
    ["ID", "MODE", "GUEST_PORT", "ADDRESS"],
    ...answers.map((endpoint) => [
      endpoint.endpointId,
      endpoint.mode,
      String(endpoint.guestPort),
      address(endpoint),
    ]),
  ],
};

export const endpoints = Command.make(
  "endpoints",
  { ...clientFlags, machine },
  (flags) =>
    withClient(flags, (client) =>
      Effect.flatMap(client.listEndpoints({ id: flags.machine }), (answers) =>
        printList(flags.json, listing, answers)
      )
    )
).pipe(Command.withDescription(actionsByName.listEndpoints.description));

export const unpublish = Command.make(
  "unpublish",
  {
    ...clientFlags,
    endpointId: Argument.String("endpoint-id").pipe(
      Argument.withSchema(EndpointId)
    ),
  },
  (flags) =>
    printResource(flags, {
      call: (client) =>
        client.unpublishEndpoint({ endpointId: flags.endpointId }),
      encode: () => ({ unpublished: flags.endpointId }),
      text: () => flags.endpointId,
    })
).pipe(Command.withDescription(actionsByName.unpublishEndpoint.description));
