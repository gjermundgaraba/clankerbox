import { BlockList, isIP } from "node:net";

import { ListenerFile, readListener } from "@clankerbox/serving";
import type { Listener } from "@clankerbox/serving";
import {
  describeFileError,
  describeIssues,
  HostId,
  Invalid,
  IpAddress,
  Port,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, FileSystem, Path, Schema } from "effect";

import { defaultMachinePorts } from "../settings.ts";
import type { HostSettings, ReservedPorts } from "../settings.ts";
import { isRuntimeKey, runtimes, settingsOf } from "./runtimes.ts";
import type { ChosenRuntime, RuntimeKey } from "./runtimes.ts";

const MachinePorts = Schema.Struct({ first: Port, last: Port }).check(
  Schema.makeFilter(({ first, last }) => first <= last || "first at most last")
);

const HostConfigFile = Schema.Struct({
  id: HostId,
  listen: ListenerFile,
  publish: Schema.optionalKey(Schema.Struct({ address: IpAddress })),
  stateDir: Schema.String,
  bases: Schema.Record(Schema.String, Schema.String),
  machinePorts: Schema.optionalKey(MachinePorts),
  runtime: Schema.Record(Schema.String, Schema.Unknown),
});

type HostConfigFile = typeof HostConfigFile.Type;

export interface HostConfig extends HostSettings {
  readonly listen: Listener;
  readonly runtime: ChosenRuntime;
}

const strictly = { onExcessProperty: "error", errors: "all" } as const;

const decodeConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(HostConfigFile)
);

const names = Object.keys(runtimes).join(", ");

const chosen = <K extends RuntimeKey>(
  name: K,
  settings: unknown
): Effect.Effect<ChosenRuntime<K>, Invalid> =>
  Schema.decodeUnknownEffect(settingsOf(name))(settings, strictly).pipe(
    Effect.map((decoded) => ({ name, settings: decoded })),
    Effect.mapError(
      (error) =>
        new Invalid({ message: `runtime.${name}: ${describeIssues(error)}` })
    )
  );

const chosenRuntime = (
  runtime: HostConfigFile["runtime"]
): Effect.Effect<ChosenRuntime, Invalid> => {
  const named = Object.entries(runtime);
  const [first] = named;

  if (first === undefined || named.length > 1) {
    return Effect.fail(
      new Invalid({
        message: `runtime: names exactly one runtime, one of ${names}, and this names ${named.length}`,
      })
    );
  }

  const [name, settings] = first;

  return isRuntimeKey(name)
    ? chosen(name, settings)
    : Effect.fail(
        new Invalid({
          message: `runtime: ${name} is no runtime this host drives, which are ${names}`,
        })
      );
};

const isEveryAddress = (address: string): boolean =>
  isIP(address) === 4
    ? address === "0.0.0.0"
    : isIP(address) === 6 && new URL(`http://[${address}]`).hostname === "[::]";

const privateAddresses = new BlockList();

privateAddresses.addSubnet("127.0.0.0", 8);

privateAddresses.addSubnet("10.0.0.0", 8);

privateAddresses.addSubnet("172.16.0.0", 12);

privateAddresses.addSubnet("192.168.0.0", 16);

privateAddresses.addSubnet("100.64.0.0", 10);

privateAddresses.addAddress("::1", "ipv6");

privateAddresses.addSubnet("fc00::", 7, "ipv6");

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

const resolveFiles = (
  settings: ChosenRuntime["settings"],
  relative: (file: string) => string
): ChosenRuntime["settings"] => {
  if ("archives" in settings) {
    return {
      ...settings,
      archives: {
        ...settings.archives,
        accessKeyIdFile: relative(settings.archives.accessKeyIdFile),
        secretAccessKeyFile: relative(settings.archives.secretAccessKeyFile),
      },
    };
  }

  if ("organization" in settings) {
    return { ...settings, apiKeyFile: relative(settings.apiKeyFile) };
  }

  return settings;
};

const resolveConfig = (
  decoded: HostConfigFile,
  directory: string,
  ephemeralPorts: ReservedPorts
): Effect.Effect<HostConfig, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const relative = (given: string) => path.resolve(directory, given);
    const runtime = yield* chosenRuntime(decoded.runtime);

    if (runtime.name === "boxd") {
      for (const [name, source] of Object.entries(decoded.bases)) {
        if (!isUuid(source)) {
          return yield* new Invalid({
            message: `bases.${name}: use the UUID of a stopped Boxd base`,
          });
        }
      }
    } else if (runtime.name !== "boat") {
      for (const [name, image] of Object.entries(decoded.bases)) {
        if (!/^\S+@sha256:[a-f0-9]{64}$/u.test(image)) {
          return yield* new Invalid({
            message: `bases.${name}: pin the image by its SHA-256 digest`,
          });
        }
      }
    }

    const machinePorts = decoded.machinePorts ?? defaultMachinePorts;
    const { listen, publish, ...rest } = decoded;

    const published =
      publish?.address ?? ("address" in listen ? listen.address : undefined);

    if (published === undefined) {
      return yield* new Invalid({
        message: "a socket listener needs publish.address for guest SSH",
      });
    }

    if (
      runtime.name === "boxd" &&
      !privateAddresses.check(
        published,
        isIP(published) === 6 ? "ipv6" : "ipv4"
      )
    ) {
      return yield* new Invalid({
        message: "use a private or loopback publish.address for Boxd guest SSH",
      });
    }

    if (isEveryAddress(published)) {
      return yield* new Invalid({
        message:
          publish === undefined
            ? `listen.address ${published} is every address, which no client can dial, and machines' SSH ports are published on listen.address unless publish.address is set: set publish.address to the address clients reach this host at`
            : `publish.address ${published} is every address, which no client can dial: set it to the address clients reach this host at`,
      });
    }

    if (
      machinePorts.first <= ephemeralPorts.last &&
      machinePorts.last >= ephemeralPorts.first
    ) {
      return yield* new Invalid({
        message: `machinePorts: must stay out of ${ephemeralPorts.first}-${ephemeralPorts.last}, ${ephemeralPorts.owner}`,
      });
    }

    const port = "port" in listen ? listen.port : undefined;

    if (
      port !== undefined &&
      port >= machinePorts.first &&
      port <= machinePorts.last
    ) {
      return yield* new Invalid({
        message: `listen.port ${port}: must lie outside ${machinePorts.first}-${machinePorts.last}, the machines' range`,
      });
    }

    return {
      ...rest,
      listen: yield* readListener(listen, relative),
      publishAddress: published,
      runtime: {
        name: runtime.name,
        settings: resolveFiles(runtime.settings, relative),
      },
      stateDir: relative(decoded.stateDir),
      bases: new Map(Object.entries(decoded.bases)),
      machinePorts,
    };
  });

export const loadConfig = (
  file: string,
  ephemeralPorts: ReservedPorts
): Effect.Effect<HostConfig, Invalid, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolved = path.resolve(file);

    const text = yield* fs.readFileString(resolved).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `couldn't read host config ${resolved}: ${describeFileError(error)}`,
            file: resolved,
          })
      )
    );

    const decoded = yield* decodeConfig(text, strictly).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `host config ${resolved}: ${describeIssues(error)}`,
            file: resolved,
          })
      )
    );

    return yield* resolveConfig(
      decoded,
      path.dirname(resolved),
      ephemeralPorts
    ).pipe(
      Effect.mapError(
        (error) =>
          new Invalid({
            message: `host config ${resolved}: ${error.message}`,
            file: resolved,
          })
      )
    );
  });
