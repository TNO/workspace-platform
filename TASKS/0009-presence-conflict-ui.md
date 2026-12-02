# 0009 Presence and conflict UI

Status: in_progress
Priority: medium
Subsystem: frontend
Depends on: 0006
Owner: Copilot
Agent: Copilot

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
- 2026-12-02: Started work; the user chose a separate managed app to preserve the offline demo and approved testing presence through the authenticated API/storage boundary and conflict recovery through the user-visible interface.
- 2026-12-02: Added advisory document presence to the authenticated API and SQLite storage. Presence expires after one minute, requires draft access, and does not change write authorization or revision checks. The separate managed UI, conflict recovery, and stale-snapshot handling are still outstanding.
