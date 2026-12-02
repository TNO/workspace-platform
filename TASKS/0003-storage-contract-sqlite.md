# 0003 Storage contract and SQLite

Status: done
Priority: high
Subsystem: storage
Depends on: 0002
Owner: unassigned
Agent: Copilot

## Context
Establish portable persistence semantics and a dependable SQLite implementation before adding identity, authorization, or provider-specific databases.

## Acceptance Criteria
- Repeatable, versioned SQLite migrations create the schema with ownership constraints and indexes.
- Mutations use expected revisions (CAS); stale writes fail without replacing newer data.
- Failed preconditions roll back the entire logical write, including its audit entry.
- Tests cover migrations on a fresh and upgraded database, concurrent revision races, and rollback.

## Implementation Notes
- Use UUID text, UTC timestamps, and JSON text; publication pointers must refer to a revision of the same document.
- Restrict destructive cascades. Application audit is append-only by convention, not tamper-proof against database operators.
- Keep the dialect-neutral storage contract provider-independent; D1 and PostgreSQL work can follow in parallel.

## Agent Notes
- 2026-12-02: Implemented the provider-independent persistence contract and Node SQLite provider. The schema stores issuer/subject identities, workspace metadata and opaque JSON content, document revisions, same-document publication pointers, audit entries, and idempotency receipts.
- Validation: migration from schema 1 to 2 preserves workspace data; tests cover fresh schema, CAS conflict and rollback of its audit entry, concurrent writers from two SQLite connections, and cross-document publication pointer rejection. SQLite uses Node's built-in `node:sqlite` (experimental in current Node), so the documented minimum is Node 22.5+; no provider resources were provisioned.
