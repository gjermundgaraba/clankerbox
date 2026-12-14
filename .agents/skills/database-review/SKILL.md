---
name: database-review
description: Review a spec or diff that changes what a database stores or how the application reads or writes it. Look for performance problems, unnecessary complexity and signs the data model needs to change.
---

# Database review

Trace the affected operation from its callers through the queries, schema and indexes. For a spec, compare the proposal with the current code. For a branch, read beyond the diff. Check what happens to existing rows.

- **Cost:** Count round trips and rows read or written per operation. What grows with the table rather than the result? Check for repeated queries, avoidable scans and locks held across slow work.
- **Complexity:** Look for duplicated facts, writes that must stay in sync, and application code that reconstructs relationships or enforces rules the database could express more simply.
- **Design:** If the same workaround appears in multiple paths, question the model. What would you store if this requirement had been there from the start? Compare the best local fix with that design.

Report only findings you can support. Cite the code or spec and show the cost in ordinary use. When a refactor wins, say so explicitly: describe the simpler model, how to migrate existing data, what code disappears and why the benefit justifies the migration. Do not edit files.
