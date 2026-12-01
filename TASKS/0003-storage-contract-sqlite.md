# 0003 Storage contract and SQLite

Status: open
Priority: high
Subsystem: storage
Depends on: 0002
Owner: unassigned
Agent: unassigned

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
- Not started.
