import { version } from "@gjermundgaraba/clankerbox-sdk";

import { identityScript } from "./guest.ts";
import type { Target } from "./runtime.ts";

const directory = "/var/lib/clankerbox";

export const launch = `exec "\${CLANKERBOX_ROOT-}${directory}/guest" "$@"`;

export const programs = [
  { name: "guest", suffix: "" },
  { name: "clankermux", suffix: "-clankermux" },
  { name: "gate", suffix: "-gate" },
] as const;

const inventory = String.raw`
use strict;
chdir (($ENV{CLANKERBOX_ROOT} // "") . "${directory}") or die;
my %mode = (guest => 0700, clankermux => 0755, gate => 0755);
sub digest {
  my ($file, $name) = @_;
  my @stat = lstat $file;
  return "-" unless @stat && -f _ && $stat[4] == $> && ($stat[2] & 07777) == $mode{$name};
  my @sum = -x "/usr/bin/sha256sum" ? ("/usr/bin/sha256sum") : ("/usr/bin/shasum", "-a", "256");
  open my $pipe, "-|", @sum, $file or die;
  my $line = <$pipe>;
  close $pipe or die;
  $line =~ /^([0-9a-f]{64}) / or die;
  return $1;
}
`;

const inspection = String.raw`${inventory}
my $kind = shift;
print qx(/usr/bin/uname -sm);
for my $name (@ARGV) {
  my $hash = digest($name, $name);
  die if $kind eq "upgrade" && $name eq "guest" && $hash eq "-";
  print "$hash\n";
}
`;

export const inspect = (
  machine: Target,
  kind: "enroll" | "upgrade"
): readonly string[] => {
  const command = [
    "/usr/bin/perl",
    "-e",
    inspection,
    "--",
    kind,
    ...programs.map(({ name }) => name),
  ];

  return kind === "upgrade"
    ? command
    : [
        "/bin/sh",
        "-ec",
        `(\n${identityScript}\n)\nshift 2\nexec "$@"`,
        "enroll",
        machine.instance,
        machine.name,
        ...command,
      ];
};

const installer = String.raw`${inventory}
use Fcntl qw(:DEFAULT :flock);
my ($id, $instance, $system, $nonce, $version) = splice @ARGV, 0, 5;
open my $lock, "<", "instance" or die;
flock $lock, LOCK_EX or die;
sub verify {
  my ($file, $expected) = @_;
  open my $in, "<", $file or die;
  read($in, my $actual, length($expected) + 2) or die;
  die unless $actual eq "$expected\n";
}
verify("instance", $instance);
verify("machine-id", $id);
die unless qx(/usr/bin/uname -sm) eq "$system\n";

my @files;
while (@ARGV) {
  my ($name, $before, $hash, $size) = splice @ARGV, 0, 4;
  my $current = digest($name, $name);
  die unless $current eq $before || $current eq $hash;
  push @files, [$name, $hash, $size, $current ne $hash];
}

my %staged;
END { unlink values %staged if $lock }
my %temporary = map { $_ => ".clankerbox-install-$_" } keys %mode;
unlink values %temporary;
for (@files) {
  my ($name, $hash, $size, $changed) = @$_;
  my $tmp = $temporary{$name};
  read(STDIN, my $bytes, $size) == $size or die;
  next unless $changed;
  sysopen my $out, $tmp, O_WRONLY|O_CREAT|O_EXCL, 0600 or die;
  $staged{$name} = $tmp;
  print {$out} $bytes or die;
  close $out or die;
  chmod $mode{$name}, $tmp or die;
  die unless digest($tmp, $name) eq $hash;
}
exit 0 unless %staged;
my $guest = $staged{guest} // "guest";
$nonce =~ /\A[0-9a-f]{32}\z/ or die;
my $hello = qx(printf '%s\n' "$nonce" | ./$guest --run);
die unless $hello eq "CBX1 $nonce $version $id $instance\n";
for my $name (qw(clankermux gate guest)) {
  next unless exists $staged{$name};
  rename $staged{$name}, $name or die;
}
`;

interface File {
  readonly name: (typeof programs)[number]["name"];
  readonly existing: string;
  readonly hash: string;
  readonly size: number;
}

export const install = (
  machine: Target,
  system: string,
  files: readonly File[],
  nonce: string
): readonly string[] => [
  "/usr/bin/perl",
  "-e",
  installer,
  "--",
  machine.name,
  machine.instance,
  system,
  nonce,
  version,
  ...files.flatMap(({ name, existing, hash, size }) => [
    name,
    existing,
    hash,
    String(size),
  ]),
];
