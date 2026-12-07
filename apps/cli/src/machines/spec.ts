import {
  BaseSpec,
  describeIssues,
  formatCpu,
  formatGib,
  formatMib,
  Invalid,
  SizeClass,
  sizeClasses,
  TemplateSpec,
} from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Option, Predicate, Record, Schema } from "effect";
import type { Command } from "effect/cli";
import { Flag } from "effect/cli";

export const sizeFlag = Flag.Literals("size", SizeClass.literals).pipe(
  Flag.withDescription(
    `The size class, as clankerbox hosts lists the ones each host offers: ${SizeClass.literals
      .map((size) => {
        const { cpu, ramMib, diskGib } = sizeClasses[size];

        return `${size} (${formatCpu(cpu)}, ${formatMib(ramMib)} RAM, ${formatGib(diskGib)} disk)`;
      })
      .join(", ")}.`
  )
);

export const copySizeArgument = {
  size: sizeFlag.pipe(
    Flag.withDescription(
      "The copy's size class, with at least its source's RAM and disk; its source's sizes by default."
    ),
    Flag.optional
  ),
};

export const withSize = (size: Option.Option<SizeClass>) =>
  Option.match(size, {
    onNone: () => ({}),
    onSome: (given) => ({ size: given }),
  });

export const hostArgument = {
  host: Flag.String("host").pipe(
    Flag.withDescription(
      "The host to place it on, as clankerbox hosts lists them: only that host is tried."
    ),
    Flag.optional
  ),
};

export const specArguments = {
  template: Flag.String("template").pipe(
    Flag.withMetavar("NAME[@BUILD]"),
    Flag.withDescription(
      "The template to create from: its current build, or the build named, such as web@3. The machine takes the build's sizes, or the class --size names."
    ),
    Flag.optional
  ),
  base: Flag.String("base").pipe(
    Flag.withDescription(
      "The base to create from, when there is no template. It runs no setup and authorizes no SSH key: build a template for that."
    ),
    Flag.optional
  ),
  runtime: Flag.String("runtime").pipe(
    Flag.withDescription(
      "With --base, the runtime to create it on, such as smolvm, as clankerbox hosts lists each host's: only a host of that runtime takes it. A template's build has its runtime."
    ),
    Flag.optional
  ),
  tailnet: Flag.Boolean("tailnet").pipe(
    Flag.withDescription(
      "With --base, join the machine to the control plane's tailnet, placing it only on a host that joins machines to it. A template's build says whether its clones join, and a fork or restore joins as its source does."
    ),
    Flag.withDefault(false)
  ),
  size: sizeFlag.pipe(
    Flag.withDescription(
      "With --base, its size class; with --template, one with at least the build's RAM and disk, the build's sizes by default."
    ),
    Flag.optional
  ),
  ...hostArgument,
};

export type SpecFlags = Command.Command.Config.Infer<typeof specArguments>;

const specNames = new Map<PropertyKey, string>([
  ["template", "--template"],
  ["base", "--base"],
  ["runtime", "--runtime"],
  ["size", "--size"],
  ["host", "--host"],
]);

const defined = (fields: Readonly<Record<string, unknown>>) =>
  Record.filter(fields, Predicate.isNotUndefined);

const decodeTemplateSpec = Schema.decodeUnknownEffect(TemplateSpec);

const decodeBaseSpec = Schema.decodeUnknownEffect(BaseSpec);

const strictly = { onExcessProperty: "error", errors: "all" } as const;

const refused = (command: string) => (error: Schema.SchemaError) =>
  new Invalid({ message: `${command}: ${describeIssues(error, specNames)}` });

export const flagsSpec = (command: string, flags: SpecFlags) =>
  Effect.gen(function* () {
    const size = Option.getOrUndefined(flags.size);
    const host = Option.getOrUndefined(flags.host);

    if (Option.isSome(flags.template)) {
      if (Option.isSome(flags.base)) {
        return yield* new Invalid({
          message: `${command}: a template's build has its base, so --template takes no --base`,
        });
      }

      if (Option.isSome(flags.runtime)) {
        return yield* new Invalid({
          message: `${command}: a template's build has its runtime, so --template takes no --runtime`,
        });
      }

      if (flags.tailnet) {
        return yield* new Invalid({
          message: `${command}: a template's build says whether its clones join the tailnet, so --template takes no --tailnet: build it with tailnet: true`,
        });
      }

      return yield* decodeTemplateSpec(
        defined({ template: flags.template.value, size, host }),
        strictly
      ).pipe(Effect.mapError(refused(command)));
    }

    if (Option.isNone(flags.base)) {
      return yield* new Invalid({
        message: `${command}: give --template, or --base with --runtime and --size`,
      });
    }

    return yield* decodeBaseSpec(
      defined({
        base: flags.base.value,
        runtime: Option.getOrUndefined(flags.runtime),
        size,
        host,
        tailnet: flags.tailnet ? true : undefined,
      }),
      strictly
    ).pipe(Effect.mapError(refused(command)));
  });
