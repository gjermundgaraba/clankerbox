import { Result } from "effect";

// Why: macOS's Perl exposes fcntl(F_GETLK), which Node's fs API does not.
export const reader = "/usr/bin/perl";

// https://github.com/openai/tart/blob/2.42.0/Sources/tart/PIDLock.swift#L36
// macOS's `struct flock` is `off_t l_start, l_len; pid_t l_pid; short l_type, l_whence` (sys/fcntl.h).
const script = [
  "use strict;",
  "use Fcntl qw(:DEFAULT :seek);",
  "for my $path (@ARGV) {",
  "  my $fh;",
  "  if (!open($fh, '<', $path)) {",
  `    print(($!{ENOENT} ? "none" : "error $!"), "\\t$path\\n");`,
  "    next;",
  "  }",
  "  my $lock = pack('q q l s s', 0, 0, 0, F_RDLCK, SEEK_SET);",
  `  if (!fcntl($fh, F_GETLK, $lock)) { print "error $!\\t$path\\n"; next; }`,
  "  my (undef, undef, $pid) = unpack('q q l s s', $lock);",
  `  print "$pid\\t$path\\n";`,
  "}",
  `print "end\\n";`,
].join("\n");

export const readerArguments = (
  paths: readonly string[]
): readonly string[] => ["-e", script, "--", ...paths];

type Holder = Result.Result<number, string>;

export const holders = (
  paths: readonly string[],
  output: string
): Result.Result<ReadonlyMap<string, Holder>, string> => {
  const lines = output.split("\n");

  if (
    lines.length !== paths.length + 2 ||
    lines.at(-2) !== "end" ||
    lines.at(-1) !== ""
  ) {
    return Result.fail(
      `it answered ${lines.length - 1} lines for ${paths.length} paths, with no end`
    );
  }

  const read = new Map<string, Holder>();

  for (const [at, path] of paths.entries()) {
    const [holder = "", named, extra] = (lines[at] ?? "").split("\t");

    if (named !== path || extra !== undefined) {
      return Result.fail(
        `it answered ${JSON.stringify(lines[at])} for ${path}`
      );
    }

    if (/^error .+$/u.test(holder)) {
      read.set(path, Result.fail(`${path}: ${holder}`));
    } else if (holder === "none" || /^\d+$/u.test(holder)) {
      read.set(path, Result.succeed(holder === "none" ? 0 : Number(holder)));
    } else {
      return Result.fail(`${path}: ${holder}`);
    }
  }

  return Result.succeed(read);
};
