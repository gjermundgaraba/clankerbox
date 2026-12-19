import { Schema } from "effect";

export const maxExecOptionsBytes = 4_194_304;

export const argument = Schema.String.check(
  Schema.makeFilter(
    (text) =>
      (text.isWellFormed() && !text.includes("\0")) ||
      "an argument must be valid Unicode without NUL"
  )
);

export const variable = /^[A-Za-z_][A-Za-z0-9_]*$/u;
