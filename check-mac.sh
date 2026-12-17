#!/bin/bash
# https://github.com/gjermundgaraba/clankerbox/blob/6ce7164c/README.md#run-a-host
set -eu
echo "Mac: $(/usr/sbin/sysctl -n hw.model) $(/usr/bin/uname -m), macOS $(/usr/bin/sw_vers -productVersion)"
echo "Free on home volume (GiB): $(df -g "$HOME" | awk 'END{print $4}')"
echo "Physical RAM (GiB): $(($(sysctl -n hw.memsize) / 1073741824))"
if command -v tart >/dev/null; then echo "Tart: $(tart --version)"; fi
hardwareModel='YnBsaXN0MDDTAQIDBAQFXxAZRGF0YVJlcHJlc2VudGF0aW9uVmVyc2lvbl8QD1BsYXRmb3JtVmVyc2lvbl8QEk1pbmltdW1TdXBwb3J0ZWRPUxACowYHBxANEAAIDys9UlRYWgAAAAAAAAEBAAAAAAAAAAgAAAAAAAAAAAAAAAAAAABc'
/usr/bin/osascript -l JavaScript -e 'function run(argv) {
  ObjC.import("Virtualization")
  const data = $.NSData.alloc.initWithBase64EncodedStringOptions(argv[0], 0)
  const model = $.VZMacHardwareModel.alloc.initWithDataRepresentation(data)
  return model.isSupported === true ? "supported" : "unsupported"
}' "$hardwareModel"
