---
name: durability
description: "Use when designing or reviewing host or provider retries, machine recovery after an interruption, growing queues, caches or bulk work. For the machine state model itself use `verify-machine-answers`."
metadata:
  upstream-source: "https://ratstack.sh/skills/durability"
  upstream-relationship: "adapted"
  upstream-reviewed: "2026-11-27"
  upstream-content-url: "https://raw.githubusercontent.com/joelhooks/rat-stack/main/skills/durability/SKILL.md"
  upstream-content-sha256: "cd35b8920bb43a6177ed57d5facca75c86f7969cd55bf6d2184a8d483e8e33db"
---

# Durability

Trace one request from the caller through the control plane and host to the provider. Check the [machine guarantees](../../../AGENTS.md#rules-the-design-relies-on) before changing what happens on failure.

## Lost answers

- At each boundary ask: could the operation already have run? Show what tells the caller the difference between a refusal and a lost reply. A timeout alone cannot answer that question.
- Interrupt the request after the remote effect but before its result is recorded. Identify what survives, which instance it describes and how recovery finds the original operation. Never turn an unknown result into a fresh make, a second step or a move to another host.
- Give each retry one owner. Bound transient retries by attempts or a deadline and select them by tagged failure. Check nested client retries too. Exhausting a request budget must not discard a durable cleanup obligation or a report still owed to the control plane.

## Work that grows

Check how many provider calls, queries and concurrent fibers one pass over the fleet creates. Bound concurrency at the source. Prefer queries over active work to scanning history or querying once per row. Check the query plan with representative data when cost depends on an index.

For each cache, identify when entries leave. Distinguish replaceable cache data from operation records and deletion tombstones that still protect machines.

Use [verify-clankerbox](../verify-clankerbox/SKILL.md) to reproduce a dropped answer or restart. Report what the caller saw and what actually ran. A fake cannot establish an undocumented provider guarantee.
