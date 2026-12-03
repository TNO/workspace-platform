# 0009 Presence and conflict UI

Status: done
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
- 2026-12-02: User requested a localhost/Auth0 happy-path platform and generic consumer app, workspace creation with self-management, role discovery, and optional JSON collection import. Confirmed importer as initial custodian with explicit editor grants. Auth0 tenant application/API setup is not yet available.
- 2026-12-02: Added the managed test UI in `apps/platform/` and localhost listener in `apps/api/src/server.ts`. With explicit approval, created a development Auth0 SPA/API and stored public configuration in ignored `.env`. Verified real user login, workspace creation/self-management, import, generic-app role discovery, and conflict preservation/retry through the visible browser. API coverage is in `tests/platform-flow.test.ts`. Keep this task in progress until repeatable browser regression coverage for conflict and access-refresh edge cases is added; this is not the full admin SPA.
- 2026-12-02: Standards/spec review identified read grants incorrectly displaying edit controls and refresh retaining an old workspace role. Added effective document permission to the public list response and refresh roles alongside workspace data. Focused tests cover read/edit grants and removal. Upgraded the new Node listener dependency to its patched release after the production audit flagged it.
- 2026-12-03: Completed repeatable Chromium regressions in `tests/browser/` using real Hono handlers and isolated SQLite databases with synthetic identities, not the live Auth0 tenant. Desktop/light and mobile/dark cases cover explicit conflict resolution, repeated CAS conflicts, advisory presence, denied saves, read-only downgrade, membership removal, and safe role refresh. Red/green regressions exposed and fixed edits typed during saves/refreshes being lost or marked saved, the wrong dirty baseline after keeping edits, and missing stale-state handling when saving or loading a conflict revision loses access. `tests/presence.test.ts` checks expiry exactly at one minute, read-only denial, and saves without presence. `pnpm test:browser` is documented in `README.md` and runs in CI; live identity-provider behavior remains outside this synthetic browser suite.
