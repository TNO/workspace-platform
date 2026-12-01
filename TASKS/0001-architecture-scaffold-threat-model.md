# 0001 Architecture, scaffold, and threat model

Status: done
Priority: high
Subsystem: architecture
Depends on: none
Owner: unassigned
Agent: Copilot

## Context
Establish a reusable, independently operated workspace framework. The repository is public by user decision; no publication, tenant provisioning, deployment, or paid resources are approved.

## Acceptance Criteria
- ADRs document deployment boundaries, profiles, security and data choices, trade-offs, deferred work, and unresolved decisions.
- A lean TypeScript/pnpm scaffold provides runnable lint, typecheck, test, and build checks without private dependencies.
- A threat model identifies relevant threats, mitigations, assumptions, and approval gates without claiming compliance.
- Validation results and any blockers are recorded below.

## Implementation Notes
- Demo is the first consumer; PAX and Scenario Spark follow in 0016–0019. Keep server implementation out of browser packages.
- No package publication or provider changes; lock dependencies and preserve standalone operation.

## Agent Notes
- 2026-12-01: Initial repository contained only README.md and .gitignore. Added scaffold, architecture/security documentation, and backlog. Package scripts and static assets are local scaffolding only; no provider resources or claims of compliance.
- Validation: `pnpm lint`, `pnpm typecheck`, `pnpm test` (2 passing tests), and `pnpm build` all pass with the committed pnpm lockfile. The first typecheck exposed a missing Mithril declaration; added the workspace type dependency and removed an unnecessary Vite global type reference.
