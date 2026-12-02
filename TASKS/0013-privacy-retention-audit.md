# 0013 Privacy, retention, and audit

Status: blocked
Priority: high
Subsystem: privacy
Depends on: 0003, 0005, 0006
Owner: unassigned
Agent: unassigned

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
