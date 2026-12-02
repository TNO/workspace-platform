# 0010 Admin SPA and client UI

Status: open
Priority: medium
Subsystem: frontend
Depends on: 0005, 0007, 0008
Owner: unassigned
Agent: unassigned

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
