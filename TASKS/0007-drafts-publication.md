# 0007 Drafts and publication

Status: done
Priority: high
Subsystem: sharing
Depends on: 0005, 0006
Owner: unassigned
Agent: unassigned

## Context
Separate private editing from immutable, owner-approved publication and sharing.

## Acceptance Criteria
- Drafts remain private to creator/explicit grants; publication defaults to admin approval.
- Publishing creates an immutable revision; later edits cannot mutate it.
- Withdraw/publish operations recheck authorization and record audit events atomically.
- Generic publication treats workspace content as opaque JSON and does not interpret consumer-specific dependencies.

## Implementation Notes
- Scenario Spark boxes/personas are consumer domain types, not generic backend entities.
- Received dependencies are read-only; publication does not grant broad workspace access.

## Agent Notes
- Generic draft privacy, immutable revisions, admin-approved publication/withdrawal, and transactional publication audit are implemented in the SQLite provider and API. The framework intentionally treats content as opaque JSON.
- PAX taxonomy dependency/classification validation is consumer-specific and belongs in the PAX integration task (0017), not in this generic framework task.
