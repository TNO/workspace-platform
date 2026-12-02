# 0015 CI and security gates

Status: done
Priority: medium
Subsystem: operations
Depends on: 0001
Owner: Copilot
Agent: Copilot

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
- 2026-12-02: Added pinned GitHub Actions CI for locked install, lint, typecheck, tests, builds, and production dependency auditing. GitHub Release runs the audit and generates a CycloneDX 1.6 SBOM from the pnpm production dependency graph; no deployment or package publishing is configured.
- The npm-oriented CycloneDX generator was incompatible with the pnpm-linked workspace, so `scripts/generate-sbom.mjs` generates the required evidence from `pnpm list --recursive --prod --depth Infinity --json`. Scan exceptions remain disallowed unless individually documented with owner and expiry.
