import { hashToken } from "@clankerbox/serving/callers";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import {
  chmod,
  read,
  scratch,
  stat,
  write,
} from "@gjermundgaraba/clankerbox-sdk/testing/files";
import { Effect, Redacted } from "effect";

import { identity, enroll } from "../../src/composition/identity.ts";

layer(NodeServices.layer)((it) => {
  it.effect(
    "only join mints a host credential; its ID, runtime and control plane cannot change",
    () =>
      Effect.gen(function* () {
        const stateDir = yield* scratch;

        const settings = {
          stateDir,
          id: "build",
          runtime: { name: "smolvm" },
          controlPlane: { url: "https://example.org" },
        } as const;

        const dir = `${stateDir}/control`;
        const file = `${dir}/identity`;
        yield* Effect.flip(identity(settings));

        yield* chmod(stateDir, 0o701);
        yield* Effect.flip(enroll({ ...settings, runtime: { name: "boat" } }));
        yield* chmod(stateDir, 0o700);

        const command = yield* enroll(settings);
        const secret = Redacted.value(yield* identity(settings));
        expect(secret).toMatch(/^cbxj_[0-9a-f]{64}$/u);
        const verifier = Buffer.from(hashToken(secret)).toString("hex");
        expect(command).toBe(
          `clankerbox-server host approve build ${verifier} --config server.json`
        );
        expect((yield* stat(file)).mode & 0o777).toBe(0o600);

        for (const change of [
          { id: "other" },
          { runtime: { name: "boxd" } },
          { controlPlane: { url: "https://example.net" } },
        ] as const) {
          const different = { ...settings, ...change };
          yield* Effect.flip(identity(different));
          yield* Effect.flip(enroll(different));
        }

        yield* chmod(stateDir, 0o701);
        expect(
          hashToken(Redacted.value(yield* identity(settings)))
        ).toStrictEqual(hashToken(secret));
        expect(yield* enroll(settings)).toBe(command);
        expect((yield* stat(stateDir)).mode & 0o777).toBe(0o701);
        yield* chmod(stateDir, 0o721);
        yield* Effect.flip(identity(settings));
        yield* chmod(stateDir, 0o701);
        yield* chmod(dir, 0o701);
        yield* Effect.flip(identity(settings));
        yield* Effect.flip(enroll(settings));
        yield* chmod(dir, 0o700);
        yield* chmod(file, 0o644);
        yield* Effect.flip(identity(settings));
        yield* chmod(file, 0o600);
        yield* write(file, (yield* read(file)).replace("cbxj_", "cbxh_"));
        const refusal = yield* Effect.flip(enroll(settings));
        expect(refusal.message).not.toContain(secret.slice(-32));
      })
  );
});
