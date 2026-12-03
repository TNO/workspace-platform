# 0010 Admin SPA and client UI

Status: done
Priority: medium
Subsystem: frontend
Depends on: 0005, 0007, 0008
Owner: Copilot
Agent: Copilot

## Context
Provide a dedicated, accessible administration experience for managed instances without relying on client-side controls for security.

## Acceptance Criteria
- Admin SPA supports workspace, membership, invitation, policy, directory, share-approval, audit, retention, and privacy workflows.
- Authorization is enforced by APIs; direct navigation or crafted client requests cannot bypass it.
- Shared client UI is keyboard accessible, labeled, and localizable; key flows have automated tests.
- Admin content and actions follow the same least-privilege and audit requirements as APIs.

## Implementation Notes
- Managed route layout is domain SPA at `/`, admin at `/admin/`, and API at `/api/v1/`; static/navigation fallback is explicit and unknown API paths return JSON 404.

## Agent Notes
- Blocked on 0008: the required in-instance sharing workflows are not complete.
- 2026-12-02: Unblocked by completion of 0008; policy, retention, and privacy capabilities still depend on the decisions tracked in 0013.
- 2026-12-02: A minimal managed happy-path UI now exists in `apps/platform/` for Auth0 login, workspace creation, JSON import, membership assignment, document grants, and publication. The full directory/sharing, invitation, audit, policy, privacy and retention UI remains open. Platform-admin gating is tracked separately in 0021.
- The managed platform and generic app now use mithril-materialized controls with persistent light/dark/system themes. Technical account ID/provider metadata is collapsed under Account details; authorization continues to use issuer and subject. Auth0 consent is documented separately from workspace registration. This refinement does not complete the remaining administration workflows.
- Added `/admin/` searchable paginated user/workspace lists, member roles/status, role assignment/removal, and initial-manager assignment. A top-right avatar menu links to `/account/`, the user's workspaces/roles, themes, and authorized administration. Consumer links can target `/admin/?workspace=...` and preserve that destination through login. Platform and workspace administrator metadata scopes are API-enforced; document access remains separate. Registration dates are instance observations, not Auth0 tenant dates. Item ownership/contribution statistics are deferred for version 1 as requested. Invitation, sharing/directory, audit, policy, retention/privacy UI, localization and permanent browser-regression tooling remain open.
- 2026-12-03: Resumed as part of 0010–0014. User approved public API/browser regression seams and configurable privacy mechanisms that remain non-destructive until an operator explicitly configures policy. Organizational/legal acceptance is not implied. Task 0009 now provides permanent desktop/light and mobile/dark Chromium tooling.
- 2026-12-03: Completed scoped invitation/revocation, directory consent and sharing approval/fork/revocation, audit, privacy-policy/retention, verified-email acceptance and own-metadata export in `apps/platform/src/workspace-tools.ts`, `administration.ts` and `main.ts`. APIs retain independent authorization; platform metadata administration does not grant content or privacy-operator capability. Settings use keyboard-accessible button tabs because the installed library's Tabs does not expose ARIA tab semantics; leaving invitations clears its one-time token. Added configurable copy/document/date locale in `i18n.ts`. `tests/browser/administration.spec.ts` and scoped API regressions pass; the full desktop/light and mobile/dark suite passes 30 cases. Inspected both rendered settings sizes and fixed wrapping/overflow. Organizational deployment acceptance remains separate.
