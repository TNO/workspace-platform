# 0011 D1 and Worker template

Status: blocked
Priority: medium
Subsystem: provider
Depends on: 0003, 0006
Owner: Copilot
Agent: Copilot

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
- 2026-12-03: Implemented the optional D1 adapter and Worker/static template. Local D1 contract tests and Worker routing/config tests pass; Wrangler `deploy --dry-run` bundles the Worker locally with D1 and static bindings and no deployment. A local Wrangler session returned HTML for `/admin/` and consumer navigation, 404 for a missing asset, JSON 404 for an unknown API route, public configuration, and 401 for unauthenticated workspace access. Bundle checks found no `node:sqlite` or PostgreSQL driver and no D1 runtime in the standalone browser bundle.
- Current official jurisdiction and Worker-processing evidence is recorded in `docs/deployment/cloudflare-d1.md`. Local tests do not establish remote staging, EU-only processing, privacy/organizational acceptance, or Pilot readiness. Those remain approval-gated and this task remains open.
- 2026-12-03: Marked blocked, rather than claiming completion, because approved remote staging and Pilot jurisdiction/processing acceptance are not authorized. The local Worker bundle and routing/provider tests pass. No remote resource has been provisioned.
