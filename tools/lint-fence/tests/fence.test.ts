import { globSync } from "node:fs";
import path from "node:path";

import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, expect, it } from "vite-plus/test";

import repository from "../../../oxlint.config.ts";
import {
  allowedImportsRule,
  noImpureRule,
  noManualRunRule,
} from "../src/index.ts";

RuleTester.describe = (text, method) => {
  describe(text, () => {
    method();
  });
};

RuleTester.it = it;

const tester = new RuleTester({
  languageOptions: { sourceType: "module", parserOptions: { lang: "ts" } },
});

type Options = NonNullable<RuleTester.ValidTestCase["options"]>;

const isJson = (value: unknown): value is Options[number] => {
  if (Array.isArray(value)) {
    return value.every(isJson);
  }

  return typeof value === "object" && value !== null
    ? Object.values(value).every(isJson)
    : ["string", "number", "boolean"].includes(typeof value) || value === null;
};

const fences = (repository.overrides ?? []).filter(
  ({ rules }) => rules?.["fence/allowed-imports"] !== undefined
);

const fencesOf = (file: string) =>
  fences.filter(
    ({ files, excludeFiles = [] }) =>
      files.some((glob) => path.matchesGlob(file, glob)) &&
      !excludeFiles.some((glob) => path.matchesGlob(file, glob))
  ).length;

const fencedInRepository = (glob: string): Options => {
  const rule = fences.find(({ files }) => files.includes(glob))?.rules?.[
    "fence/allowed-imports"
  ];

  if (!Array.isArray(rule)) {
    throw new TypeError(`oxlint.config.ts fences no imports of ${glob}`);
  }

  return rule.slice(1).filter(isJson);
};

const domain = fencedInRepository("apps/server/src/*.ts");

const hostDomain = fencedInRepository("apps/host/src/*.ts");

const chart = fencedInRepository("apps/server/src/chart.ts");

const onBothDomains = <Case extends { readonly options?: Options }>(
  each: Case
): Case[] =>
  each.options === domain ? [each, { ...each, options: hostDomain }] : [each];

const platform = fencedInRepository("apps/host/src/platform/*.ts");

const adapter = fencedInRepository("apps/host/src/platform/*/*.ts");

tester.run("allowed-imports", allowedImportsRule, {
  valid: [
    { code: 'import { Effect } from "effect";', options: domain },
    { code: 'import { setup } from "xstate";', options: chart },
    { code: 'import type { Lease } from "./store.ts";', options: chart },
    { code: 'export type { Lease } from "./store.ts";', options: chart },
    { code: 'type Lease = import("./store.ts").Lease;', options: chart },
    { code: 'import type { Held } from "./runtime.ts";', options: domain },
    {
      code: 'export { parseId } from "@gjermundgaraba/clankerbox-sdk";',
      options: domain,
    },
    {
      code: 'const sdk = await import("@gjermundgaraba/clankerbox-sdk");',
      options: domain,
    },
    { code: 'import { describe } from "./process.ts";', options: platform },
    { code: 'import { describe } from "../process.ts";', options: adapter },
    { code: 'import { Runtime } from "../../runtime.ts";', options: adapter },
  ].flatMap(onBothDomains),
  invalid: [
    ...[
      "apps/host/src/main.ts",
      "apps/server/src/main.ts",
      "apps/cli/src/main.ts",
      "apps/cli/src/**/*.ts",
    ].map((glob) => ({
      name: `${glob} cannot import from tests`,
      code: 'import "../tests/support.ts";',
      options: fencedInRepository(glob),
      errors: [{ messageId: "notAllowed" }],
    })),
    {
      code: 'import { make } from "../tart/tart.ts";',
      options: adapter,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'import { Store } from "./store.ts";',
      options: chart,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'import { type Lease } from "./store.ts";',
      options: chart,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'export { Store } from "./store.ts";',
      options: chart,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'const store = await import("./store.ts");',
      options: chart,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'import { randomBytes } from "node:crypto";',
      options: domain,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'import type { Store } from "./platform/sqlite.ts";',
      options: domain,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'export * from "@effect/platform-node/NodeServices";',
      options: domain,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'const process = await import("effect/process");',
      options: domain,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'type Socket = import("node:net").Socket;',
      options: domain,
      errors: [{ messageId: "notAllowed" }],
    },
    {
      code: 'const fs = require("node:fs");',
      options: domain,
      errors: [{ messageId: "notAllowed" }],
    },
  ].flatMap(onBothDomains),
});

describe("oxlint.config.ts", () => {
  it("fences each source file of every app and package under one rule", () => {
    const files = globSync("{apps,packages}/*/src/**/*.ts", {
      cwd: `${import.meta.dirname}/../../..`,
    });

    expect(files).not.toHaveLength(0);
    expect(files.filter((file) => fencesOf(file) !== 1)).toStrictEqual([]);
  });
});

tester.run("no-impure", noImpureRule, {
  valid: [
    "const when = context.Date;",
    "const dice = Math.floor(2.5);",
    "const dice = globalThis.Math.floor(2.5);",
    "const crypted = { crypto: 1 };",
  ],
  invalid: [
    { code: "const now = Date.now();", errors: [{ messageId: "impure" }] },
    { code: "const now = new Date();", errors: [{ messageId: "impure" }] },
    { code: "const now = Date();", errors: [{ messageId: "impure" }] },
    { code: "const dice = Math.random();", errors: [{ messageId: "impure" }] },
    {
      code: "const dice = globalThis.Math.random();",
      errors: [{ messageId: "impure" }],
    },
    {
      code: "const id = globalThis.crypto.randomUUID();",
      errors: [{ messageId: "impure" }],
    },
  ],
});

tester.run("no-manual-run", noManualRunRule, {
  valid: [
    "const all = Stream.runCollect(stream);",
    'import { Runtime } from "effect";',
  ],
  invalid: [
    {
      code: "Effect.runPromise(program);",
      errors: [{ messageId: "manualRun" }],
    },
    {
      code: "program.pipe(NodeRuntime.runMain);",
      errors: [{ messageId: "manualRun" }],
    },
    {
      code: "const runtime = ManagedRuntime.make(layer);",
      errors: [{ messageId: "manualRun" }],
    },
    {
      code: 'import { runPromise } from "effect/Effect";',
      errors: [{ messageId: "manualRun" }],
    },
    {
      code: 'import { ManagedRuntime } from "effect";',
      errors: [{ messageId: "manualRun" }],
    },
  ],
});
