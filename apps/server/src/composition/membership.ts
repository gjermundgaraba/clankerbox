import { randomUUID } from "node:crypto";

import { editPrivate, readPrivate } from "@clankerbox/serving/callers";
import { HostId, Invalid, secretKind } from "@gjermundgaraba/clankerbox-sdk";
import { Effect, Schema } from "effect";

const name = "hosts";

const valid = Schema.is(
  Schema.Tuple([
    HostId,
    Schema.String.check(
      Schema.makeFilter((text) => secretKind(text) === "hash")
    ),
    Schema.Literals(["active", "draining", "revoked"]),
    Schema.String.check(Schema.isUUID(4)),
  ])
);

export interface Binding {
  readonly id: string;
  readonly verifier: string;
  readonly status: "active" | "draining" | "revoked";
  readonly generation: string;
}

const invalid = (dir: string, reason: string) =>
  new Invalid({
    file: `${dir}/${name}`,
    message: `${dir}/${name}: ${reason}`,
  });

const parse = Effect.fnUntraced(function* (
  dir: string,
  text: string | undefined
) {
  if (text === undefined) {
    return yield* invalid(
      dir,
      "missing host file; restore it with the matching state database"
    );
  }

  const rows = new Map<string, Binding>();
  const verifiers = new Set<string>();

  for (const [line, raw] of text.split("\n").entries()) {
    if (raw === "") {
      continue;
    }

    const fields = raw.split(" ");

    if (!valid(fields)) {
      return yield* invalid(dir, `invalid host entry at line ${line + 1}`);
    }

    const [id, verifier, status, generation] = fields;

    if (rows.has(id) || verifiers.has(verifier)) {
      return yield* invalid(
        dir,
        `duplicate ID or verifier at line ${line + 1}`
      );
    }

    rows.set(id, { id, verifier, status, generation });
    verifiers.add(verifier);
  }

  return rows;
});

export const readBindings = (dir: string) =>
  Effect.flatMap(readPrivate(dir, name), (text) => parse(dir, text));

export type Edit =
  | {
      readonly action: "approve" | "restore";
      readonly id: string;
      readonly verifier: string;
    }
  | { readonly action: "drain" | "resume" | "revoke"; readonly id: string }
  | { readonly action: "reorder"; readonly ids: readonly string[] };

const change = Effect.fnUntraced(function* (
  dir: string,
  rows: Map<string, Binding>,
  edit: Edit
) {
  const { action } = edit;

  if (action === "reorder") {
    const ordered = new Map<string, Binding>();

    for (const id of edit.ids) {
      const row = rows.get(id);

      if (row === undefined || row.status === "revoked" || ordered.has(id)) {
        return yield* invalid(dir, "use each non-revoked host ID exactly once");
      }

      ordered.set(id, row);
    }

    for (const row of rows.values()) {
      if (row.status === "revoked") {
        ordered.set(row.id, row);
      }
    }

    if (ordered.size !== rows.size) {
      return yield* invalid(dir, "missing a non-revoked host ID");
    }

    return ordered;
  }

  const { id } = edit;
  const current = rows.get(id);

  if (action === "approve" || action === "restore") {
    if (!Schema.is(HostId)(id) || secretKind(edit.verifier) !== "hash") {
      return yield* invalid(
        dir,
        "supply the host ID and its full SHA-256 verifier"
      );
    }

    const { verifier } = edit;

    if (action === "approve" && current !== undefined) {
      if (current.verifier !== verifier || current.status === "revoked") {
        return yield* invalid(dir, "host ID already reserved");
      }

      return rows;
    }

    if (
      action === "restore" &&
      (current?.status !== "revoked" || current.verifier !== verifier)
    ) {
      return yield* invalid(
        dir,
        "restore requires the original revoked ID and verifier"
      );
    }

    return rows.set(id, {
      id,
      verifier,
      status: action === "approve" ? "active" : "draining",
      generation: randomUUID(),
    });
  }

  if (current === undefined || current.status === "revoked") {
    return yield* invalid(dir, "expected a non-revoked host");
  }

  const statuses = {
    revoke: "revoked",
    drain: "draining",
    resume: "active",
  } as const;

  return rows.set(id, { ...current, status: statuses[action] });
});

export const update = (dir: string, edit: Edit) =>
  editPrivate(dir, name, (current) =>
    Effect.gen(function* () {
      const rows = yield* change(dir, yield* parse(dir, current), edit);

      const write = Array.from(
        rows.values(),
        ({ id, verifier, status, generation }) =>
          `${id} ${verifier} ${status} ${generation}\n`
      ).join("");

      yield* parse(dir, write);

      return { value: undefined, write };
    })
  );
