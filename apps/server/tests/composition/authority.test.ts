import { mintToken } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import {
  read,
  scratch,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, FileSystem, Redacted } from "effect";
import { TestClock } from "effect/testing";

import { make } from "../../src/composition/authority.ts";
import { readBindings, update } from "../../src/composition/membership.ts";
import { open } from "../../src/platform/sqlite.ts";
import { Store } from "../../src/store.ts";
import { facts } from "../chart-rows.ts";

const setup = Effect.gen(function* () {
  const dir = yield* scratch;
  const file = `${dir}/hosts`;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, "", { mode: 0o600 });
  const id = "linux";
  const { token, hash } = mintToken("host", id);

  const approve = {
    action: "approve",
    id,
    verifier: Buffer.from(hash).toString("hex"),
  } as const;

  const store = yield* open({ stateDir: dir });

  return { dir, file, store, id, approve, token };
});

layer(NodeServices.layer)((it) => {
  it.effect(
    "approval reserves both names and verifiers, even after revocation or a concurrent edit",
    () =>
      Effect.gen(function* () {
        const { dir, file, id, approve, store } = yield* setup;
        yield* store.insertMachine({ ...facts(), state: "made.settled" });
        expect(
          (yield* Effect.flip(
            make(dir).pipe(Effect.provideService(Store, store))
          ))._tag
        ).toBe("Invalid");
        yield* update(dir, approve);
        const contents = yield* read(file);
        yield* write(file, contents.replace("active", "unknown"));
        yield* Effect.flip(readBindings(dir));
        yield* write(file, contents);
        const raced = `${file}.new`;
        yield* write(raced, "busy");
        yield* Effect.flip(update(dir, { action: "revoke", id }));
        expect(yield* read(raced)).toBe("busy");
        yield* (yield* FileSystem.FileSystem).remove(raced);
        yield* Effect.flip(update(dir, { action: "reorder", ids: [] }));
        yield* Effect.flip(
          update(dir, { ...approve, verifier: "a".repeat(64) })
        );
        expect(yield* read(file)).toBe(contents);
        yield* update(dir, { action: "revoke", id });
        yield* Effect.flip(update(dir, approve));
        yield* Effect.flip(update(dir, { ...approve, id: "other" }));
        yield* Effect.flip(
          update(dir, {
            ...approve,
            action: "restore",
            verifier: "b".repeat(64),
          })
        );
        expect((yield* readBindings(dir)).get(id)?.status).toBe("revoked");
      })
  );

  it.effect(
    "live host approval checks the right credential, preserves drain and fences a rapid restore",
    () =>
      Effect.gen(function* () {
        const { dir, file, id, approve, token, store } = yield* setup;
        let next = yield* readBindings(dir);

        const authority = yield* make(
          dir,
          Effect.sync(() => next)
        ).pipe(Effect.provideService(Store, store));

        const reload = Effect.gen(function* () {
          next = yield* readBindings(dir);
          yield* TestClock.adjust(1000);
        });

        const login = authority.authenticate(id, token);
        expect(yield* login).toBeUndefined();
        yield* update(dir, approve);
        yield* reload;
        const grant = yield* login;
        expect(grant?.valid()).toBe(true);
        expect(
          yield* authority.authenticate(id, mintToken("host", id).token)
        ).toBeUndefined();
        const member = (yield* authority.fleet).members[0]!;
        yield* update(dir, { action: "drain", id });
        yield* update(dir, approve);
        yield* reload;
        expect(member.eligible("base")).toBe(false);
        expect(member.eligible("copy")).toBe(true);

        yield* update(dir, { action: "revoke", id });
        yield* update(dir, { ...approve, action: "restore" });
        yield* reload;
        expect(grant?.valid()).toBe(false);
        expect(member.eligible("copy")).toBe(false);
        expect((yield* authority.fleet).members[0]?.draining).toBe(true);
        const restored = yield* login;
        expect(restored?.valid()).toBe(true);

        const saved = yield* read(file);
        yield* write(file, "");
        yield* reload;
        expect(restored?.valid()).toBe(false);
        yield* Effect.flip(authority.fleet);
        yield* write(file, saved.replace(approve.verifier, "a".repeat(64)));
        yield* reload;
        yield* Effect.flip(authority.fleet);
        yield* write(file, saved);
        yield* reload;
        expect((yield* login)?.valid()).toBe(true);
        expect(restored?.valid()).toBe(false);
      })
  );

  it.effect(
    "a caller token cannot join even with its own verifier; a stalled read cannot extend access",
    () =>
      Effect.gen(function* () {
        const { dir, id, approve, token, store } = yield* setup;
        const caller = mintToken("caller", "client");
        yield* update(dir, approve);
        yield* update(dir, {
          ...approve,
          id: "other",
          verifier: Buffer.from(caller.hash).toString("hex"),
        });
        const rows = yield* readBindings(dir);
        let delay = 0;

        const next = Effect.suspend(() =>
          delay === 0
            ? Effect.succeed(rows)
            : Effect.as(Effect.sleep(delay), rows)
        );

        const authority = yield* make(dir, next).pipe(
          Effect.provideService(Store, store)
        );

        expect(
          yield* authority.authenticate("other", caller.token)
        ).toBeUndefined();
        expect(
          yield* authority.authenticate(id, Redacted.make(approve.verifier))
        ).toBeUndefined();
        const login = authority.authenticate(id, token);
        const grant = (yield* login)!;
        delay = 4000;
        yield* TestClock.adjust(3000);
        yield* grant.revoked;
        expect(grant.valid()).toBe(false);
        expect(yield* login).toBeUndefined();
        yield* TestClock.adjust(2000);
        expect(yield* login).toBeUndefined();
        delay = 0;
        yield* TestClock.adjust(1000);
        expect((yield* login)?.valid()).toBe(true);
      })
  );
});
