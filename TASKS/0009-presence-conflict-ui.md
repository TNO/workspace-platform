# 0009 Presence and conflict UI

Status: open
Priority: medium
Subsystem: frontend
Depends on: 0006
Owner: unassigned
Agent: unassigned

## Context
Surface concurrent editing context without presenting advisory presence as a lock or risking silent data loss.

## Acceptance Criteria
- Presence expires and has no authorization or write-locking effect.
- Revision conflicts warn users and preserve local unsaved edits until an explicit resolution.
- UI explains when a snapshot is stale after access changes and refreshes safely.
- Tests cover expiration and that presence cannot bypass CAS or overwrite a conflicting save.

## Implementation Notes
- No real-time collaboration or cross-workspace editing.

## Agent Notes
- Not started.
