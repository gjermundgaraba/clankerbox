import { eslintCompatPlugin } from "vite-plus/lint/plugins";
import type { Context, ESTree, Rule } from "vite-plus/lint/plugins";

type Comment = ESTree.Comment;

type Node = ESTree.Node;

const directives = [
  /^(?:oxlint-|eslint-|biome-ignore\b)/u,
  /^@ts-(?:expect-error|ignore|nocheck)\b/u,
  /^(?:prettier|oxfmt)-ignore\b/u,
  /^\/\s*<reference\s/u,
  /^@(?:vitest-environment|jsxImportSource)\b/u,
  /^[@#]__(?:PURE|NO_SIDE_EFFECTS)__$/u,
  /^@vite-ignore$/u,
  /^webpack/u,
  /^(?:istanbul|c8|v8)\s+ignore\b/u,
];

const licenseNotice = /Copyright|SPDX-License-Identifier|License/iu;

const upstreamLink = /https?:\/\//u;

const whyMark = /^\s*Why:\s+\S/u;

const whyLines = 4;

const functionTypes = new Set<Node["type"]>([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

const isFunctionBody = (node: Node, parent: Node): boolean =>
  functionTypes.has(parent.type) && "body" in parent && parent.body === node;

const isDirective = (comment: Comment): boolean => {
  const text = comment.value.replace(/^\*/u, "").trim();

  return directives.some((directive) => directive.test(text));
};

const isJsDoc = (comment: Comment): boolean =>
  comment.type === "Block" && comment.value.startsWith("*");

const namedDeclarations = new Set<Node["type"]>([
  "ClassDeclaration",
  "FunctionDeclaration",
  "TSDeclareFunction",
  "TSEnumDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
]);

const declaredNames = (statement: Node): string[] => {
  if (statement.type === "VariableDeclaration") {
    return statement.declarations.flatMap((declarator) =>
      declarator.id.type === "Identifier" ? [declarator.id.name] : []
    );
  }

  return namedDeclarations.has(statement.type) &&
    "id" in statement &&
    statement.id?.type === "Identifier"
    ? [statement.id.name]
    : [];
};

const exportedNames = (program: ESTree.Program): Set<string> =>
  new Set(
    program.body.flatMap((statement) => {
      if (
        statement.type === "ExportNamedDeclaration" &&
        statement.source === null
      ) {
        return statement.specifiers.map((specifier) =>
          specifier.local.type === "Identifier"
            ? specifier.local.name
            : specifier.local.value
        );
      }

      if (
        statement.type === "ExportDefaultDeclaration" &&
        statement.declaration.type === "Identifier"
      ) {
        return [statement.declaration.name];
      }

      return [];
    })
  );

const documentedNode = (context: Context, comment: Comment): Node | null => {
  const token = context.sourceCode.getTokenAfter(comment);

  if (token === null) {
    return null;
  }

  let node = context.sourceCode.getNodeByRangeIndex(token.start);

  while (
    node !== null &&
    node.parent !== null &&
    node.parent.type !== "Program" &&
    node.parent.start === token.start
  ) {
    node = node.parent;
  }

  return node;
};

const isPublicApi = (node: Node | null, exported: Set<string>): boolean => {
  let current = node;

  while (current !== null) {
    if (
      current.type === "ExportNamedDeclaration" ||
      current.type === "ExportDefaultDeclaration"
    ) {
      return true;
    }

    const { parent } = current;

    if (parent === null || isFunctionBody(current, parent)) {
      return false;
    }

    if (parent.type === "Program") {
      return declaredNames(current).some((declared) => exported.has(declared));
    }

    current = parent;
  }

  return false;
};

const continuesRun = (previous: Comment | undefined, comment: Comment) =>
  previous?.type === "Line" &&
  comment.type === "Line" &&
  !whyMark.test(comment.value) &&
  comment.loc.start.line === previous.loc.end.line + 1 &&
  comment.loc.start.column === previous.loc.start.column;

const commentRuns = (comments: readonly Comment[]): Comment[][] => {
  const runs: Comment[][] = [];

  for (const comment of comments) {
    const run = runs.at(-1);

    if (run !== undefined && continuesRun(run.at(-1), comment)) {
      run.push(comment);
    } else {
      runs.push([comment]);
    }
  }

  return runs;
};

const isLicenseHeader = (
  run: readonly Comment[],
  index: number,
  program: ESTree.Program
): boolean =>
  index === 0 &&
  (run[0]?.start ?? 0) <=
    (program.body[0]?.start ?? Number.POSITIVE_INFINITY) &&
  run.some((comment) => licenseNotice.test(comment.value));

const isWhy = (run: readonly Comment[]): boolean =>
  run[0]?.type === "Line" && whyMark.test(run[0].value);

export const noProseComments: Rule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Allow only license headers, tool directives, public-API JSDoc, comments that link an upstream source and short `// Why:` comments.",
    },
    messages: {
      prose:
        "Express this in names or types; a comment must be a directive, public-API JSDoc, a `// Why:` reason, or link an upstream source.",
      longWhy: `A \`// Why:\` comment is at most ${String(whyLines)} lines: keep the reason, and move the rest to a test, a name or the commit message.`,
    },
    schema: [],
  },
  create(context) {
    return {
      Program(program) {
        const comments = context.sourceCode
          .getAllComments()
          .filter((comment) => comment.type !== "Shebang");

        const exported = exportedNames(program);

        for (const [index, run] of commentRuns(comments).entries()) {
          const [first] = run;
          const last = run.at(-1);

          if (first !== undefined && last !== undefined && isWhy(run)) {
            if (run.length > whyLines) {
              context.report({
                loc: { start: first.loc.start, end: last.loc.end },
                messageId: "longWhy",
              });
            }

            continue;
          }

          const runAllowed =
            isLicenseHeader(run, index, program) ||
            run.some((comment) => upstreamLink.test(comment.value));

          for (const comment of run) {
            const allowed =
              runAllowed ||
              isDirective(comment) ||
              (isJsDoc(comment) &&
                isPublicApi(documentedNode(context, comment), exported));

            if (!allowed) {
              context.report({ loc: comment.loc, messageId: "prose" });
            }
          }
        }
      },
    };
  },
};

export default eslintCompatPlugin({
  meta: { name: "clanker" },
  rules: { "no-prose-comments": noProseComments },
});
