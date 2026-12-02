# 0005 Workspaces, RBAC, and invitations

Status: done
Priority: high
Subsystem: authorization
Depends on: 0003, 0004
Owner: Copilot
Agent: Copilot

## Context
Implement tenant/workspace isolation and explicit authorization, with invitations and safeguards against privilege loss.

## Acceptance Criteria
- Active membership, ownership, or explicit grants are checked for every operation and atomically rechecked for writes.
- Role/policy tests cover regular, editor, and admin permissions; admin is not implicit content access.
- Invitation tokens are single-use, stored hashed, expire by default after seven days, and are not logged; replay and expiry are rejected.
- Verified email is required for invite acceptance; invitation and authorization attempts are rate-limited and audited without secrets.
- Last-admin protections hold under concurrent removal/demotion attempts.

## Implementation Notes
- Implement the agreed policy matrix: published reads for active owner/member or accepted recipient members; drafts for creator/explicit grant; editor/admin create; admin approval by default for publish; owner admin for external sharing/catalogue; recipient admin accepts; own-workspace membership management; workspace creation capability enabled by default; fork only with explicit owner permission.
- Bootstrap administrators only through an audited operator command; no default password.

## Agent Notes
- 2026-12-02: Added versioned SQLite memberships, explicit document grants, hashed single-use invitations with seven-day expiry, verified-email acceptance, durable per-actor/action rate limits, and audited invitation/access attempts. Authorization is rechecked in SQLite write transactions; the last active admin cannot be removed or demoted, including under concurrent writes.
- Added authenticated Hono routes in `apps/api/src/workspaces.ts`. The access-token verifier exposes an email only when the signed access-token claim has `email_verified: true`; email remains a verified invitation attribute, not an identity key.
- Tests in `tests/workspace-authorization.test.ts`, `tests/workspace-api.test.ts`, and `tests/membership-race.test.ts` cover member/editor/admin policy, admin content isolation, invite expiry/replay/email match, redacted audit, rate limits, and concurrent admin removal.
- Sharing/fork operations remain in task 0008; the workspace authorization foundation is ready for that flow.
