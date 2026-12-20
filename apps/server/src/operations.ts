import type { Report, Step } from "@clankerbox/host-contract";
import { Internal } from "@gjermundgaraba/clankerbox-sdk";
import { Data, Effect } from "effect";

import type { Interface as Hosts } from "./hosts.ts";
import type { Operation } from "./store.ts";

type RunningReport = Report & { readonly status: "running" };

export type TerminalReport = Report & {
  readonly status: "done" | "failed" | "cancelled";
};

export type Polled =
  | { readonly at: "running"; readonly report: RunningReport }
  | { readonly at: "ended"; readonly report: TerminalReport }
  | { readonly at: "lost"; readonly why: string }
  | { readonly at: "unreachable" };

export class Unsendable extends Data.TaggedError("Unsendable")<{
  readonly why: string;
}> {}

export const cutShort = ({ kind, name }: Operation) =>
  new Internal({ message: `the ${kind} of ${name} ended on its host` });

export const unreported = ({ kind, resource, name }: Operation, why: string) =>
  new Internal({
    message: `the ${kind} of ${resource} ${name} ended before its host reported it: ${why}`,
  });

const unreachable = { at: "unreachable" } as const;

const received = (op: Operation, report: Report): Polled | undefined => {
  if (report.id !== op.id) {
    return unreachable;
  }

  const { status } = report;

  if (status === "absent") {
    return undefined;
  }

  if (report.boot !== op.boot) {
    return unreachable;
  }

  return status === "running"
    ? { at: "running", report: { ...report, status } }
    : { at: "ended", report: { ...report, status } };
};

export const poll = (
  hosts: Hosts,
  op: Operation,
  {
    cut,
    step,
  }: {
    readonly cut: boolean;
    readonly step: Effect.Effect<Step, Internal | Unsendable>;
  }
): Effect.Effect<Polled, Internal> =>
  Effect.gen(function* () {
    if (cut) {
      yield* Effect.ignore(
        hosts.operation(op.host, "change", (send) =>
          send((api) => api.cancelOperation({ id: op.id }))
        )
      );
    }

    const report = yield* hosts.operation(op.host, "wait", (send) =>
      send((api) => api.waitOperation({ id: op.id }))
    );

    const known = received(op, report);

    if (known !== undefined) {
      return known;
    }

    if (report.boot !== op.boot) {
      return { at: "lost", why: "its host restarted" } as const;
    }

    if (cut) {
      return {
        at: "lost",
        why: "a later request cut it short before its host had it",
      } as const;
    }

    return yield* hosts
      .operation(op.host, "change", (send) =>
        Effect.flatMap(step, (built) =>
          send((api) =>
            api.runOperation({
              id: op.id,
              boot: op.boot,
              sequence: op.sequence,
              step: built,
            })
          )
        )
      )
      .pipe(
        Effect.map((sent) => received(op, sent) ?? unreachable),
        Effect.catchTag("Conflict", ({ message }) =>
          Effect.as(
            Effect.logWarning(`host ${op.host} refused ${op.id}: ${message}`),
            { at: "lost", why: `its host refused it: ${message}` } as const
          )
        )
      );
  }).pipe(
    Effect.catchTag("Unsendable", ({ why }) =>
      Effect.succeed<Polled>({
        at: "lost",
        why: `its host never had it, and it can't be sent: ${why}`,
      })
    ),
    Effect.catchTag(["Invalid", "Unanswered", "Incompatible", "Unsent"], () =>
      Effect.succeed(unreachable)
    )
  );

export const collect = (hosts: Hosts, op: Operation): Effect.Effect<void> =>
  Effect.ignore(
    hosts.operation(op.host, "change", (send) =>
      send((api) => api.collectOperation({ id: op.id }))
    )
  );
