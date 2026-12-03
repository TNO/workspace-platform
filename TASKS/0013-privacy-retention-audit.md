# 0013 Privacy, retention, and audit

Status: done
Priority: high
Subsystem: privacy
Depends on: 0003, 0005, 0006
Owner: Copilot
Agent: Copilot

## Context
Implement privacy operations, retention controls, and useful audit records while minimizing sensitive data collection.

## Acceptance Criteria
- Export is authorized, bounded, and redacts secrets and unrelated users' data.
- Deletion, retention, and legal-hold behavior is explicit, testable, and does not silently bypass a hold.
- Purge/restore behavior is exercised and documented.
- Audit omits secrets, content bodies, and unnecessary IP data; operator/database access limitations are stated.
- Tests cover export authorization, deletion, retention expiry, and legal hold.

## Implementation Notes
- Retention period, GDPR/legal roles, and organizational policy mapping remain open decisions; do not invent official data classifications or claim legal compliance.

## Agent Notes
- Blocked pending authorized decisions on retention duration, legal-hold policy, GDPR/legal roles, and organizational policy mapping. These are explicitly left open in the task and must not be inferred by implementation.
- 2026-12-03: User authorized configurable technical mechanisms, with destructive operations disabled until an operator explicitly configures policy and organizational acceptance remaining pending. Implementing without assigning GDPR/legal roles, official classifications, or default retention durations. API/browser, real provider-contract, and operator export/migration/restore test seams were approved.
- 2026-12-03: Implemented separately configured privacy operators, versioned workspace policy, explicit 25-document retention batches, deletion/purge legal holds, document-scoped receipt cleanup, scoped contentless audit and bounded own-metadata export across providers. Defaults do not enable retention or purge. `tests/privacy-workflows.test.ts`, provider tests and `tests/migration-storage.test.ts` cover authorization, expiry/grace, holds and post-deletion restore followed by purge without resurrection. `docs/deployment/privacy.md` states database/operator, external backup, WAL/media and old-backup restore limitations. This completes technical controls only: durations, GDPR/legal roles, audit/backup retention and organizational acceptance still require authorized decisions.
- 2026-12-03: Reopened during final review: D1's 100-statement atomic cap can prevent a larger purge batch from progressing. Correcting provider planning/execution against the real guarded-statement budget and adding a large-backlog public-contract regression before closing.
- 2026-12-03: Resolved the review finding: D1 planning and execution now select a smaller bounded batch within the guarded atomic write budget, with accurate `hasMore` for further explicitly confirmed batches. The 25-document API limit is a ceiling, not a promise of 25 candidates on every provider. The real-D1 large-purge-backlog regression passes; final verification passed all 80 Node tests (including real PostgreSQL, no skips), 30 browser cases, types, lint, builds and the local Worker dry-run. No organizational policy approval or remote acceptance is implied.
