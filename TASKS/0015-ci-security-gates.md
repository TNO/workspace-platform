# 0015 CI and security gates

Status: open
Priority: medium
Subsystem: operations
Depends on: 0001
Owner: unassigned
Agent: unassigned

## Context
Make releases repeatable and provide evidence for dependency and build review without implying that scanners prove security.

## Acceptance Criteria
- CI runs locked install, lint, typecheck, tests, and builds on supported changes.
- Release pipeline generates an SBOM and runs configured dependency/security scans.
- Deployment is protected by explicit environment approval; no production deployment is enabled by default.
- Scan exceptions are scoped, reviewed, documented with expiry/owner, and cannot silently suppress failures.

## Implementation Notes
- Pin releases and use lockfiles. Do not publish packages or configure credentials until ownership, namespace, and licensing are confirmed.

## Agent Notes
- Not started.
