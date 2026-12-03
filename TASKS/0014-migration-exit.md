# 0014 Migration and exit

Status: done
Priority: medium
Subsystem: migration
Depends on: 0003, 0006, 0013
Owner: Copilot
Agent: Copilot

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
- 2026-12-03: Resumed after approval of configurable, fail-closed technical privacy mechanisms and public operator/storage regression seams. Implementing explicit issuer/subject mapping, encrypted bounded exports, transactional staging/resume and conservative rollback; organizational policy approval remains outside this implementation.
- 2026-12-03: Completed schema-10 allowlisted/checksummed AES-GCM manifests, exact issuer/subject and workspace mapping with dual grant-remapping approval, preserved historical actors and existing target profiles, policy-gated operator commands and private mapping templates. Added read-only dry-run, bounded transactional staging/idempotent resume, commit confirmation and unchanged-state/hold-protected rollback. `tests/migration-storage.test.ts` exercises SQLite/local-D1 round trips and post-deletion restore/purge; PostgreSQL integration exercises D1/PostgreSQL in both directions. `tests/migration-operator.test.ts` verifies independent persisted-D1 CLI processes as well as policy, encryption, verified mapping and rollback. A mixed synchronous-child/Miniflare helper stalled before constructing the adapter; independent public CLI processes pass, and the adapter's fresh-instance/schema-inspection regression also passes. `docs/deployment/migration.md` documents cutover, rollback and export/backup custody; source data is never automatically removed and remote D1 operation is not claimed.
- 2026-12-03: Reopened during final review: D1 rollback's per-identity deletes can exceed the atomic statement cap after a valid larger import. Replacing that unbounded shape and proving rollback with at least 100 newly imported identities before closing.
- 2026-12-03: Resolved the rollback finding with set-based added-identity cleanup that preserves unrelated users. Real D1 regressions cover a committed import with at least 100 added identities; independent operator processes also exercise the maximum 10-workspace selection through dry-run/stage/commit/export/rollback. Final two-axis review against `d325f59` identified one Standards judgment (Node/Worker subject-validation drift, now shared and regression-tested) and two Spec defects (D1 purge and rollback statement budgets, both fixed). All 80 Node and 30 browser cases pass, with types/lint/build and Worker dry-run passing. No review finding remains unresolved; 0011's approved remote staging and Pilot acceptance gates remain blocked separately.
