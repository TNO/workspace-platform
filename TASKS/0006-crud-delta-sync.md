# 0006 CRUD and delta sync

Status: open
Priority: high
Subsystem: sync
Depends on: 0003, 0005
Owner: unassigned
Agent: unassigned

## Context
Support managed document editing without whole-workspace replacement, lost updates, or stale authorization.

## Acceptance Criteria
- Saves are object-level deltas with CAS expected revisions; conflicts return 409 and preserve unsaved client edits.
- Mutation IDs are actor/workspace scoped and bound to a payload hash; duplicate replay is idempotent and a mismatched payload is rejected.
- Object mutation and audit write are atomic.
- Opaque change cursors represent a consistent snapshot watermark; each page re-evaluates authorization.
- Access changes produce safe tombstones or force a fresh snapshot; expired cursors require resnapshot.
- Tests cover independent object saves, conflicts, mutation replay, access revocation, and cursor expiry.

## Implementation Notes
- Presence is advisory only. Do not silently fall back to local managed-data storage or enable an offline cloud-content cache.

## Agent Notes
- Not started.
