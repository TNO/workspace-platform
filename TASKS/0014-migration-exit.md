# 0014 Migration and exit

Status: blocked
Priority: medium
Subsystem: migration
Depends on: 0003, 0006, 0013
Owner: unassigned
Agent: unassigned

## Context
Support auditable migration and exit between providers without exporting credentials or misattributing identities.

## Acceptance Criteria
- Versioned JSON manifest includes checksums; dry-run reports validation and planned changes without mutation.
- Bounded transactional staging supports rollback and idempotent resume.
- Identity mapping uses verified issuer/subject, never email; no password hashes or secrets are exported.
- Encrypted sensitive exports and approved cross-workspace grant remapping are supported.
- D1→SQLite/PostgreSQL and reverse round-trip tests compare content and authorization semantics.

## Implementation Notes
- Distinguish user-authorized export from operator migration; live inter-instance federation is out of scope.

## Agent Notes
- Blocked on 0013, whose retention, legal-hold, and privacy policy decisions are unresolved.
