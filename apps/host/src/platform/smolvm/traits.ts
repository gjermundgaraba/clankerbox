import type { RuntimeTraits } from "@clankerbox/host-contract/traits";
import { RuntimeName } from "@gjermundgaraba/clankerbox-sdk";

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/data/resources.rs#L253
const leastRamMib = 64;

// The guest kernel smolvm ships boots no more, on either architecture, and libkrun reserves the
// live-resize slots of a running machine up to the same count:
// https://github.com/smol-machines/smolvm/blob/v1.37.7/lib/linux-x86_64/libkrun.provenance#L6
// https://github.com/smol-machines/libkrunfw/blob/216959180aca9b7c56125d48a121ae91f0b77d03/Makefile#L119-L120
// https://github.com/smol-machines/libkrunfw/blob/216959180aca9b7c56125d48a121ae91f0b77d03/config-libkrunfw_x86_64#L344
// https://github.com/smol-machines/libkrunfw/blob/216959180aca9b7c56125d48a121ae91f0b77d03/config-libkrunfw_aarch64#L398
// https://github.com/smol-machines/libkrun/blob/7641156ec061e9ce330ec262998111b2c9284ff3/src/vmm/src/builder.rs#L888-L901
const mostCpu = 16;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/machine.rs#L5048
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/machine.rs#L7036
// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/cli/machine.rs#L7127
// https://github.com/smol-machines/libkrun/blob/7641156ec061e9ce330ec262998111b2c9284ff3/src/libkrun/src/lib.rs#L2793
const mostRamMib = 2 ** 32 - 1;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/live_resize.rs#L368-L381
export const ramStepMib = 128;

// https://github.com/smol-machines/libkrun/blob/7641156ec061e9ce330ec262998111b2c9284ff3/src/vmm/src/builder.rs#L4318-L4332
export const ramGrowthMib = 64 * 1024;

// https://github.com/smol-machines/smolvm/blob/v1.37.7/src/agent/live_resize.rs#L391-L404
export const traits: RuntimeTraits = {
  runtime: RuntimeName.make("smolvm"),
  images: "references",
  captureFrom: "either",
  copies: "any",
  resize: {
    running: "grow",
    stopped: "any",
    live: { ramStepMib, ramGrowthMib, cpu: true },
  },
  sizes: { _tag: "free" },
  limits: {
    least: { ramMib: leastRamMib },
    most: { cpu: mostCpu, ramMib: mostRamMib },
  },
};
