---
name: effect-codebase
description: "Use when designing or reviewing ClankerBox’s Effect domain boundaries, service and Layer placement, package dependencies or a restructure. For routine API questions use the installed Effect sources."
metadata:
  upstream-source: "https://ratstack.sh/lore/structure-effect-by-domain"
  upstream-relationship: "reference"
  upstream-reviewed: "2026-10-31"
  upstream-content-url: "https://raw.githubusercontent.com/joelhooks/rat-stack/main/.brain/resources/lore/structure-effect-by-domain.svx"
  upstream-content-sha256: "f6c2e322f303030f3fe5aac9ba5396139f5b6ec30347f34be2952416c84c7169"
  upstream-services-source: "https://ratstack.sh/lore/services-capture-dependencies"
  upstream-services-relationship: "reference"
  upstream-layers-source: "https://ratstack.sh/lore/layers-make-dependencies-explicit"
  upstream-layers-relationship: "reference"
  upstream-hexagonal-source: "https://ratstack.sh/lore/hexagonal-architecture"
  upstream-hexagonal-relationship: "reference"
  upstream-tests-source: "https://ratstack.sh/lore/tests-that-earn-their-place"
  upstream-tests-relationship: "reference"
  upstream-fence-source: "https://ratstack.sh/lore/the-fence"
  upstream-fence-relationship: "reference"
  upstream-comments-source: "https://ratstack.sh/lore/no-comments"
  upstream-comments-relationship: "reference"
  upstream-machines-source: "https://ratstack.sh/lore/lifecycles-are-machines"
  upstream-machines-relationship: "reference"
  upstream-capabilities-source: "https://ratstack.sh/lore/one-capability-every-surface"
  upstream-capabilities-relationship: "reference"
  upstream-cartridges-source: "https://ratstack.sh/lore/cartridges"
  upstream-cartridges-relationship: "reference"
  upstream-errors-source: "https://ratstack.sh/lore/error-model"
  upstream-errors-relationship: "reference"
  upstream-basics-source: "https://ratstack.sh/lore/effect-basics"
  upstream-basics-relationship: "reference"
  upstream-schemas-source: "https://ratstack.sh/lore/schemas-define-the-boundary"
  upstream-schemas-relationship: "reference"
  upstream-restart-source: "https://ratstack.sh/lore/restart-from-known-state"
  upstream-restart-relationship: "reference"
---

# Effect codebase

Start with the repository’s [boundaries](../../../AGENTS.md#boundaries), [house style](../../../AGENTS.md#house-style) and [Effect instructions](../../../AGENTS.md#effect). Load `architecture` for the design. Review without editing unless the requester asked for a change.

## Follow an operation

- Trace the contract, its callers, the domain decision, the adapter and the entry that supplies the Layer. Identify the owner of each fact. Moving files does not fix duplicate ownership.
- Decide which boundary a change crosses. A client operation belongs in the SDK contract. An operation between the control plane and a host belongs in the host contract. Keep provider types and error translation in the runtime adapter.
- Capture stable dependencies and configuration when building a service. Keep request-specific inputs explicit. Let tests supply their own Layers without importing production assembly.
- Add a port when it expresses a domain operation and keeps vendor types out, translates failures or has distinct implementations. Avoid interfaces that only rename another service’s methods.

## Check a restructure

Move definitions with their domain. Check imports, including test-only dependencies, against `oxlint.config.ts`. Distinguish a move from a change to a wire contract, stored state or a published entry point. Verify those changes at the consuming boundary, not just by compiling the workspace.

For a dependency change, follow [Dependencies](../../../AGENTS.md#dependencies). Compare the workspace catalog with the package’s published dependencies, peer ranges and exports. Check the SDK root without Node-only adapters and the CLI with its installed dependencies.

In a review, cite each affected path, the concrete cost to a caller or maintainer and the simpler alternative. Say which boundaries you could not check.
