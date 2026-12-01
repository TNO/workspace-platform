# 0005 Workspaces, RBAC, and invitations

Status: open
Priority: high
Subsystem: authorization
Depends on: 0003, 0004
Owner: unassigned
Agent: unassigned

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
- Not started.
