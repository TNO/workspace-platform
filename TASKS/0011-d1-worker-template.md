# 0011 D1 and Worker template

Status: done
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
- 2026-12-03: User authorized dedicated staging in the logged-in Cloudflare account and global Worker execution for staging. Created `workspace-platform-staging` D1 with explicit `jurisdiction: eu`, confirmed by `wrangler d1 info` (EEUR, no read replicas). Uploaded the dedicated Worker/static assets and generated its cursor secret directly into Worker secrets without writing it to source or output. Instance configuration is ignored at `.local/cloudflare-staging/wrangler.toml`; the reusable template remains unchanged. Publishing and remote binding checks are blocked on the account's first-time `workers.dev` subdomain setup. Auth0 CLI authentication has also expired; reauthentication is needed to append staging callback/origin URLs while preserving local URLs. Database schema initialization and remote contract tests have not run yet. Global processing permission is staging-only, not production or Pilot approval.
- 2026-12-03: Completed approved staging at `https://workspace-platform-staging.tno-user-management.workers.dev/admin/` after account onboarding, the user-selected account subdomain rename, and Auth0 CLI reauthentication. Preserved localhost Auth0 URLs and removed the retired staging origin. Carried the existing explicit administrator configuration into Worker secrets and recorded its deployment-configuration audit. `scripts/verify-d1-staging.ts` initializes schema through the real remote D1 binding and proves profile registration/sync, concurrent revision conflicts, atomic audit-failure rollback and grant revocation using unique synthetic fixtures. A deterministic local regression caught stale revision CAS failures misclassified as access denials; `packages/storage-d1/src/sql-database.ts` now distinguishes unchanged authorization reads from changed permissions. Native browser testing caught missing `fetch_redirect_error` compatibility support for secure UserInfo requests; enabled that flag in the reusable template and live instance instead of allowing redirects. Removed all temporary diagnostic headers, verified profile sync returns 200, and repeated sign-in successfully. Browser workspace creation assigns the signed-in user owner/manager as expected. All 80 Node tests (real PostgreSQL, no skips), 30 browser cases, types, lint and builds pass. EU database location is verified; global Worker processing is explicitly allowed for this staging instance. This closes the template/staging task, not production or organizational/Pilot acceptance.
- 2026-12-03: Finished the native browser happy path by importing a single synthetic JSON item, opening the generic app with the owner/manager role, and saving revision 2. Confirmed no alerts or unsaved edits. No real crime scripts or local workspace collections were transferred.
