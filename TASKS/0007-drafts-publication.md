# 0007 Drafts and publication

Status: open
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
- Published PAX content includes only resolved, authorized, not-more-restricted taxonomy dependencies.
- Dependency validation rejects missing, unauthorized, or more-restricted references.
- Withdraw/publish operations recheck authorization and record audit events atomically.

## Implementation Notes
- Scenario Spark boxes/personas are consumer domain types, not generic backend entities.
- Received dependencies are read-only; publication does not grant broad workspace access.

## Agent Notes
- Not started.
