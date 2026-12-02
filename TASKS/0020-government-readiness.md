# 0020 Government readiness

Status: blocked
Priority: high
Subsystem: governance
Depends on: 0013, 0014, 0015, 0018, 0019
Owner: unassigned
Agent: unassigned

## Context
Assess whether a separately operated framework instance can be used in a government context; this is an evidence and approval gate, not a compliance declaration.

## Acceptance Criteria
- Evidence matrix covers security controls, privacy/data flow, operations, hosting, identity, migration/exit, and open residual risks.
- Current BIO2 and Rijksbreed Cloudbeleid requirements are verified against official sources and the applicable organizational interpretation.
- Data classification mapping, GDPR/legal roles, contracts, hosting approvals, and risk acceptance are supplied by authorized owners.
- Government profile remains blocked from real use until written approvals and residual-risk acceptance exist.
- No code/documentage claims certification or official classification absent evidence.

## Implementation Notes
- Government candidate uses same Vite UI with Hono Node container and SQLite/PostgreSQL on approved infrastructure; no provider is assumed.

## Agent Notes
- Blocked on 0013, 0014, 0018, and 0019, plus authorized owner input for data classification, legal roles, contracts, hosting approvals, and residual-risk acceptance. No compliance or approval claims are made.
