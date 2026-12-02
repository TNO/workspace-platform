# 0021 Instance administration

Status: open
Priority: high
Subsystem: authorization
Depends on: 0005
Owner: unassigned
Agent: unassigned

## Context
An independently operated application instance may restrict workspace creation and workspace-admin assignment to its platform administrators. A person can simultaneously hold different roles in different workspaces. This is instance-level authorization, not a shared identity directory across consumers.

## Acceptance Criteria
- An instance can enforce a platform-administrator capability for workspace creation and initial workspace-admin assignment.
- Workspace roles remain scoped to each workspace and are enforced independently of platform administration.
- Platform administration does not implicitly grant document content access.
- Bootstrap, role changes, and administrative actions are authenticated, authorized, and audited.
- The standalone profile remains usable without the managed instance.

## Agent Notes
- 2026-12-02: User described PAX platform admins creating workspaces and assigning workspace admins, while users can hold different roles across workspaces. Existing workspace creation is currently enabled for any authenticated user; do not claim this capability is already implemented.
