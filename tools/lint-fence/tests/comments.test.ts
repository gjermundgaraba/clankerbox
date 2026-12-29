import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, it } from "vite-plus/test";

import { noProseComments } from "../src/comments.ts";

RuleTester.describe = (text, method) => {
  describe(text, () => {
    method();
  });
};

RuleTester.it = it;

const tester = new RuleTester({
  languageOptions: { sourceType: "module", parserOptions: { lang: "ts" } },
});

const prose = { messageId: "prose" };

const lines = (...source: string[]) => source.join("\n");

tester.run("no-prose-comments", noProseComments, {
  valid: [
    {
      name: "a shebang and a license header of several lines",
      code: lines(
        "#!/usr/bin/env node",
        "// Adapted from upstream's config loader",
        "// (MIT, Copyright (c) 2025 Someone).",
        "load();"
      ),
    },
    {
      name: "a tool directive",
      code: "// @ts-expect-error -- The fixture is malformed on purpose.\nload();",
    },
    {
      name: "JSDoc on an exported declaration and its members",
      code: lines(
        "/** The parsed settings. */",
        "export interface Settings {",
        "  /** Where the settings live. */",
        "  readonly path: string;",
        "}",
        'export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {',
        "  /** The id nobody owns. */",
        "  id: Schema.String,",
        "}) {}"
      ),
    },
    {
      name: "JSDoc on a declaration exported by name",
      code: lines(
        "/** Saves the settings. */",
        "function save() { return 1; }",
        "export { save };"
      ),
    },
    {
      name: "a run of lines that links an upstream source",
      code: lines(
        "// A fact that needs two lines, with its source",
        "// on the second: https://example.com/docs#fact",
        "load();"
      ),
    },
    {
      name: "a reason marked Why:, up to four lines",
      code: lines(
        "// Why: a shell copies a string whole at each append, so values",
        "// wait in at most 1000 variables, named in strings of 100, and",
        "// a value's lines are joined 1000 at a time, then its pieces",
        "// at once.",
        "load(); // Why: the store announces each write."
      ),
    },
  ],
  invalid: [
    {
      name: "prose in a line, block or trailing comment",
      code: lines(
        "// Loads the user.",
        "load();",
        "/* Loads the user. */",
        "load(); // Loads the user."
      ),
      errors: [prose, prose, prose],
    },
    {
      name: "a license word after code",
      code: "load();\n// See the License for details.\nload();",
      errors: [prose],
    },
    {
      name: "prose that starts like a directive",
      code: "// eslint is not used here.\nload();",
      errors: [prose],
    },
    {
      name: "JSDoc on a private declaration and its members",
      code: lines(
        "/** The user. */",
        "interface User {",
        "  /** The name. */",
        "  name: string;",
        "}",
        "export const run = () => load();"
      ),
      errors: [prose, prose],
    },
    {
      name: "JSDoc inside an exported function's body",
      code: lines(
        "export function run() {",
        "  /** The answer. */",
        "  const answer = 42;",
        "  return answer;",
        "}"
      ),
      errors: [prose],
    },
    {
      name: "prose separated from a linked comment by a blank line",
      code: "// https://example.com/docs\n\n// Loads again.\nload();",
      errors: [prose],
    },
    {
      name: "a Why: comment of five lines, and prose directly above one",
      code: lines(
        "// Why: one.",
        "// two.",
        "// three.",
        "// four.",
        "// five.",
        "load();",
        "// Loads the user.",
        "// Why: the cache is cold at start.",
        "load();"
      ),
      errors: [
        { messageId: "longWhy", line: 1, endLine: 5 },
        { ...prose, line: 7 },
      ],
    },
  ],
});
