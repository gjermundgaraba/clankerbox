import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/data/resources.rs#L253
const leastRamMib = 64;

// The guest kernel smolvm ships boots no more, on either architecture:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/lib/linux-x86_64/libkrun.provenance#L6
// https://github.com/smol-machines/libkrunfw/blob/216959180aca9b7c56125d48a121ae91f0b77d03/Makefile#L119-L120
// https://github.com/smol-machines/libkrunfw/blob/216959180aca9b7c56125d48a121ae91f0b77d03/config-libkrunfw_x86_64#L344
// https://github.com/smol-machines/libkrunfw/blob/216959180aca9b7c56125d48a121ae91f0b77d03/config-libkrunfw_aarch64#L398
const mostCpu = 16;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/machine.rs#L5048
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/machine.rs#L7036
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/machine.rs#L7127
// https://github.com/smol-machines/libkrun/blob/7641156ec061e9ce330ec262998111b2c9284ff3/src/libkrun/src/lib.rs#L2793
const mostRamMib = 2 ** 32 - 1;

export const traits: RuntimeTraits = {
  runtime: RuntimeName.make("smolvm"),
  captureFrom: "either",
  copies: "any",
  resize: "any",
  sizes: { _tag: "free" },
  limits: {
    least: { ramMib: leastRamMib },
    most: { cpu: mostCpu, ramMib: mostRamMib },
  },
};
