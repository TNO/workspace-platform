# 0006 CRUD and delta sync

Status: done
Priority: high
Subsystem: sync
Depends on: 0003, 0005
Owner: Copilot
Agent: Copilot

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
- 2026-12-02: Added object-level document create/update/delete with CAS revisions, actor/workspace-scoped mutation receipts, canonical payload hashing, idempotent replay, and atomic audit/change-log writes. Conflicting writes return a typed conflict and do not replace the saved document.
- Added consistent published snapshots and paginated AES-GCM-encrypted cursors bound to workspace and issuer/subject. Every page rechecks active membership and document grants; access changes and deletes force a fresh snapshot, removed members are denied, and expired cursors return HTTP 410.
- Implemented in `packages/storage-contract/src/index.ts`, `packages/storage-sqlite/src/index.ts`, `apps/api/src/sync.ts`, and `apps/api/src/workspaces.ts`. Tests cover independent documents, CAS conflicts, replay mismatch, access revocation, cursor expiry, and concurrent writers.
- Presence and client-side conflict-resolution UI remain task 0009; this API never silently falls back to local managed-data storage.
