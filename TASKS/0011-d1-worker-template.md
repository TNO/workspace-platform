# 0011 D1 and Worker template

Status: open
Priority: medium
Subsystem: provider
Depends on: 0003, 0006
Owner: unassigned
Agent: unassigned

## Context
Implement an optional Cloudflare deployment profile for a dedicated Pilot instance.

## Acceptance Criteria
- Local provider tests and approved staging tests pass against the D1 adapter.
- Batch behavior is proven atomic under failed preconditions and concurrent revision races.
- Template uses static assets plus a dedicated Hono Worker and D1 database, with same-origin route handling and JSON API 404.
- EU jurisdiction and data processing locations are verified from current official/provider evidence before any Pilot acceptance; Worker processing location is not inferred from D1 location.
- No resources are provisioned without explicit approval.

## Implementation Notes
- No shared runtime/database across consumers. Keep Cloudflare optional; no Cloudflare package is a dependency of standalone builds.

## Agent Notes
- Not started.
