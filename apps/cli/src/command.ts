import {
  Client,
  RequestId,
  newRequestId,
  ClankerboxError,
  clankerboxErrors,
  Invalid,
  MachineRefusal,
  retryable,
} from "@gjermundgaraba/clankerbox-sdk";
import type { Labels } from "@gjermundgaraba/clankerbox-sdk";
import type { FileSystem, Path, PlatformError } from "effect";
import {
  Console,
  Context,
  Data,
  DateTime,
  Duration,
  Effect,
  Option,
  Runtime,
  Schema,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type { HttpClient } from "effect/http";

import { loadConfig } from "./config.ts";
import { parseSeconds } from "./units.ts";

export class LocalProcess extends Context.Service<
  LocalProcess,
  {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly write: (
      stream: "stdout" | "stderr",
      chunk: string | Uint8Array
    ) => Effect.Effect<void, PlatformError.PlatformError>;
  }
>()("@gjermundgaraba/clankerbox/LocalProcess") {}

export class Exited extends Data.TaggedError("Exited")<{
  readonly code: number;
}> {
  override readonly [Runtime.errorReported] = false;

  override get [Runtime.errorExitCode](): number {
    return this.code;
  }
}

const encodeFailure = Schema.encodeSync(ClankerboxError);

export const ErrorDocument = Schema.Union(
  clankerboxErrors.map(({ fields: { _tag, ...fields } }) =>
    Schema.Struct({ ...fields, tag: _tag, retryable: Schema.Boolean })
  )
);

const errorDocument = (error: ClankerboxError) => {
  const { _tag, ...fields } = encodeFailure(error);

  return {
    ...fields,
    tag: _tag,
    retryable: retryable(error),
  };
};

export const errorText = (error: {
  readonly _tag: string;
  readonly message: string;
}): string => `${error._tag}: ${error.message}`;

const machineChange = ({ action, id }: ClankerboxError) =>
  [action?.replace(/Machine$/u, ""), id].join(" ").trim();

export const refusalText = (error: MachineRefusal) =>
  `${error._tag}: ${machineChange(error)} refused. Nothing queued. ${error.message}`;

const failureText = (error: ClankerboxError) => {
  const { _tag, action, message, operationId, requestId } = error;

  if (requestId === undefined || action?.endsWith("Machine") !== true) {
    return errorText(error);
  }

  if (operationId !== undefined && _tag !== "Busy") {
    const change = `${_tag}: ${machineChange(error)}`;

    return _tag === "Unavailable"
      ? `${change} ${message}`
      : `${change} accepted, operation ${operationId} failed: ${message}`;
  }

  return (_tag !== "Conflict" || error.recorded === true) &&
    Schema.is(MachineRefusal)(error)
    ? refusalText(error)
    : errorText(error);
};

const failText = (error: ClankerboxError) =>
  Effect.andThen(
    Console.error(`clankerbox: ${failureText(error)}`),
    Effect.fail(new Exited({ code: 1 }))
  );

export const fail =
  (
    json: boolean,
    writeJson: (text: string) => Effect.Effect<void> = Console.log
  ) =>
  (error: ClankerboxError) =>
    json
      ? Effect.andThen(
          writeJson(JSON.stringify({ error: errorDocument(error) })),
          Effect.fail(new Exited({ code: 1 }))
        )
      : failText(error);

export const table = (rows: ReadonlyArray<readonly string[]>): string => {
  const widths: number[] = [];

  for (const row of rows) {
    for (const [column, cell] of row.entries()) {
      widths[column] = Math.max(widths[column] ?? 0, cell.length);
    }
  }

  return rows
    .map((row) =>
      row
        .map((cell, column) =>
          column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)
        )
        .join("  ")
    )
    .join("\n");
};

export const clientFlags = {
  json: Flag.Boolean("json").pipe(
    Flag.withDescription(
      "Print JSON: the result, or {error}: the error's fields, its tag and whether it is retryable."
    ),
    Flag.withDefault(false)
  ),
  config: Flag.String("config").pipe(
    Flag.withDescription(
      "The client config file. Default: $XDG_CONFIG_HOME/clankerbox/config.json."
    ),
    Flag.optional
  ),
};

export const requestFlags = {
  requestId: Flag.String("request-id").pipe(
    Flag.withSchema(RequestId),
    Flag.withDescription(
      "Supply an ID for later lookup. By default prints a fresh ID to stderr before sending."
    ),
    Flag.optional
  ),

  ...clientFlags,
};

export const mutationFlags = {
  ...requestFlags,
  timeout: Flag.String("timeout").pipe(
    Flag.withMetavar("DURATION"),
    Flag.withDescription(
      "Stop waiting after this long, for the reply and for the machine or build to rest together, such as 90s or 10m; unbounded by default. A timeout does not cancel an accepted operation."
    ),
    Flag.optional
  ),
  noWait: Flag.Boolean("no-wait").pipe(
    Flag.withDescription(
      "Print the operation ID for clankerbox operation follow without waiting for completion."
    ),
    Flag.withDefault(false)
  ),
};

export type MutationFlags = Command.Command.Config.Infer<typeof mutationFlags>;

export const requestFor = Effect.fnUntraced(function* ({
  requestId,
}: Command.Command.Config.Infer<typeof requestFlags>) {
  if (Option.isSome(requestId)) {
    return requestId.value;
  }

  const generated = newRequestId();
  yield* Console.error(`clankerbox: request ${generated}`);

  return generated;
});

export type ClientFlags = Command.Command.Config.Infer<typeof clientFlags> & {
  readonly timeout?: Option.Option<string>;
  readonly noWait?: boolean;
};

export const parsed = <A>(
  flag: Option.Option<string>,
  name: string,
  parse: (name: string, text: string) => Effect.Effect<A, Invalid>
) => Effect.transposeOption(Option.map(flag, (text) => parse(name, text)));

const pairPattern = /^(?<key>[^=]+)=(?<value>.*)$/su;

export const labelled = (
  texts: readonly string[]
): Effect.Effect<{ readonly labels?: Labels }, Invalid> =>
  Effect.gen(function* () {
    if (texts.length === 0) {
      return {};
    }

    const pairs: Record<string, string> = {};

    for (const text of texts) {
      const { key, value } = pairPattern.exec(text)?.groups ?? {};

      if (key === undefined || value === undefined) {
        return yield* new Invalid({
          message: `--label ${JSON.stringify(text)} isn't a KEY=VALUE pair`,
        });
      }

      pairs[key] = value;
    }

    return { labels: pairs };
  });

export const labelFlag = Flag.String("label").pipe(
  Flag.withMetavar("KEY=VALUE"),
  Flag.withDescription(
    "A label to find the machine by; repeat for more. Labels are set at creation."
  ),
  Flag.atLeast(0)
);

export const labelFilterFlag = Flag.String("label").pipe(
  Flag.withMetavar("KEY=VALUE"),
  Flag.withDescription(
    "List only machines with this label and value; repeat to require more."
  ),
  Flag.atLeast(0)
);

export const pairsText = (
  pairs: Readonly<Record<string, string>> | undefined
): string =>
  pairs === undefined || Object.keys(pairs).length === 0
    ? "-"
    : Object.entries(pairs)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ");

type Services = FileSystem.FileSystem | Path.Path | HttpClient.HttpClient;

export const withClient = <A, R>(
  flags: ClientFlags,
  body: (
    client: Client.Interface
  ) => Effect.Effect<A, ClankerboxError | Invalid, R>
): Effect.Effect<A, Exited, R | Services> =>
  Effect.gen(function* () {
    const timeout = yield* parsed(
      flags.timeout ?? Option.none(),
      "--timeout",
      parseSeconds
    );

    const config = yield* loadConfig(flags.config);

    const client = yield* Client.make(config.connection, {
      timeout: Option.getOrUndefined(Option.map(timeout, Duration.seconds)),
      noWait: flags.noWait,
    }).pipe(
      Effect.mapError(
        ({ message }) => new Invalid({ message, file: config.file })
      )
    );

    return yield* body(client);
  }).pipe(Effect.catch(fail(flags.json)));

export const print = (
  json: boolean,
  document: () => object,
  text: () => string
) => (json ? Console.log(JSON.stringify(document())) : Console.log(text()));

export const machineArgument = Argument.String("machine").pipe(
  Argument.withDescription("The machine's ID.")
);

interface Listing<A> {
  readonly key: string;
  readonly encode: (answer: A) => object;
  readonly rows: (answers: readonly A[], now: DateTime.Utc) => string[][];
}

export const printList = <A>(
  json: boolean,
  listing: Listing<A>,
  answers: readonly A[]
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;

    if (json) {
      yield* Console.log(
        JSON.stringify({
          [listing.key]: answers.map((answer) => listing.encode(answer)),
        })
      );
    } else if (answers.length > 0) {
      yield* Console.log(table(listing.rows(answers, now)));
    } else {
      yield* Console.error(`clankerbox: no ${listing.key} to list`);
    }
  });

export const listCommand = <A>(
  options: Listing<A> & {
    readonly name: string;
    readonly description: string;
    readonly read: (
      client: Client.Interface
    ) => Effect.Effect<readonly A[], ClankerboxError>;
  }
) =>
  Command.make(options.name, clientFlags, (flags) =>
    withClient(flags, (client) =>
      Effect.flatMap(options.read(client), (answers) =>
        printList(flags.json, options, answers)
      )
    )
  ).pipe(Command.withDescription(options.description));

export const printResource = <A, R>(
  flags: ClientFlags,
  resource: {
    readonly call: (
      client: Client.Interface
    ) => Effect.Effect<A, ClankerboxError | Invalid, R>;
    readonly encode: (resource: A) => object;
    readonly text: (resource: A, now: DateTime.Utc) => string;
  }
) =>
  withClient(flags, (client) =>
    Effect.gen(function* () {
      const replied = yield* resource.call(client);
      const now = yield* DateTime.now;

      yield* print(
        flags.json,
        () => resource.encode(replied),
        () => resource.text(replied, now)
      );
    })
  );

export const newId = ({ id }: { readonly id: string }) => id;

export const deleted = (
  json: boolean,
  id: string,
  removal: Effect.Effect<Client.Deleted, ClankerboxError>
) =>
  removal.pipe(
    Effect.flatMap((outcome) =>
      outcome === "absent" && !json
        ? Console.error(`clankerbox: ${id} was already gone`)
        : print(
            json,
            () => ({ deleted: id }),
            () => id
          )
    )
  );
