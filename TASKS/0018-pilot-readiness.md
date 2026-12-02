# 0018 Pilot readiness

Status: blocked
Priority: high
Subsystem: deployment
Depends on: 0011, 0013, 0015, 0017
Owner: unassigned
Agent: unassigned

## Context
Prepare (but do not autonomously deploy) an isolated Pilot profile for a single authorized instance.

## Acceptance Criteria
- Staging and production resources are separate; each instance has dedicated hostname, runtime, database, OIDC configuration, secrets, backups, audit, and release process.
- Runbook covers provisioning, operations, incident handling, backup/restore, and teardown.
- Pilot data is limited to generic synthetic/non-sensitive content; no case files or restricted police intelligence.
- Written hosting, security, privacy, and residual-risk approvals are recorded before any real deployment or data.
- Any Cloudflare use verifies current EU data-processing details; D1 region alone is not treated as proof of EU-only processing.

## Implementation Notes
- No paid resources or deployment without approval; no production state is created by task completion alone.

## Agent Notes
- Blocked on 0011, 0013, and 0017. The task also requires written hosting, security, privacy, and residual-risk approvals; no deployment or real data is authorized.
