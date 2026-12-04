# 0021 Instance administration

Status: blocked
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
- Implemented explicit server-side platform-admin allowlisting by issuer/subject, optional platform-admin-only workspace creation, initial-manager assignment, and scoped user/workspace/member metadata APIs. Platform administration does not confer content access or automatically join the administrator to a workspace. Bootstrap configuration changes are deployment-operation audit records; membership changes retain their authenticated actor. No first-user promotion is performed. The localhost creator profile is preserved unless the operator enables the restrictive policy. Deployment-specific bootstrap/operation approval and the broader administration workflows remain open.
- Bootstrap/configuration changes require the explicit `--apply-administration-configuration` operator command, with OS-account attribution, action and outcome; unchanged audited configuration is accepted on normal restart. Legacy unattributed configuration records must be explicitly re-applied rather than silently accepted or retrospectively attributed.
- 2026-12-04: The Node entrypoint enforces the audited configuration, but
  `apps/cloudflare/src/index.ts` currently applies Worker environment settings
  without checking `recordAdministrationConfiguration`. Do not claim the
  bootstrap audit criterion is complete for D1. A trusted Cloudflare operator
  attribution and rollout procedure must be established before enforcing it;
  no change to staging is authorized.
- User chose an explicitly authorized local operator command with OS-account
  attribution; remote rollout requires separate approval. Worker API requests
  now reject missing or mismatched audited administrator configuration. Local
  D1 setup is documented; remote preparation remains an approval-gated step.
