# 0008 In-instance federation

Status: blocked
Priority: medium
Subsystem: federation
Depends on: 0005, 0007
Owner: unassigned
Agent: unassigned

## Context
Allow explicit discovery and sharing between workspaces within a single independently operated instance.

## Acceptance Criteria
- Directory/catalogue participation is opt-in and exposes only approved metadata, never members, authors, private drafts, or bodies.
- Offer/request/accept/revoke flow requires owner approval and recipient-admin acceptance; content is unavailable before acceptance.
- Received documents reference permitted current published revisions, deduplicate by document ID, and cannot be re-shared transitively.
- Revocation removes access; fork creates an independent copy only when the owner explicitly allows it and revocation cannot recall that copy.
- Tests cover a fixture with five owned and twenty received documents, acceptance, denial, revocation, and no-transitive-share behavior.

## Implementation Notes
- No inter-instance federation or live cross-workspace editing/contributions.

## Agent Notes
- Blocked until 0007 is complete. Its PAX taxonomy authorization/classification validation remains unresolved because the PAX consumer schema is not configured in this workspace.
