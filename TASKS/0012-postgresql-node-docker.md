# 0012 PostgreSQL, Node, and Docker

Status: done
Priority: medium
Subsystem: provider
Depends on: 0003, 0006
Owner: unassigned
Agent: unassigned

## Context
Provide a government-compatible deployment candidate that can run on approved infrastructure without binding the browser UI to a provider.

## Acceptance Criteria
- Adapter passes the real PostgreSQL integration suite, including migrations, CAS races, and transaction rollback.
- Node/Hono container runs as non-root, has health checks, and documents configuration and secret handling.
- Backup and restore procedure is exercised and its recovery evidence recorded.
- Hosting location and suitability remain subject to documented organizational approval.

## Implementation Notes
- SQLite remains useful for local/small deployments; PostgreSQL is the production candidate where required. No hosting provider is assumed or provisioned.

## Agent Notes
- Extracted the v1-v9 migrations into the shared async SQL engine and added SQLite/PostgreSQL adapters; schema 10 extends that shared migration stream.
- `POSTGRES_INTEGRATION=1 pnpm exec tsx --test tests/postgres-storage.test.ts` passed all seven real local PostgreSQL checks: schema upgrade/data preservation, rollback after stale CAS, legal hold and document-scoped retention purge, D1→PostgreSQL→D1 migration with publication/grant authorization, concurrent CAS, last-admin/revocation races, and synthetic pg_dump/restore. The exact ephemeral test container was removed afterward.
- Baseline async SQLite storage/API and runtime configuration tests passed (32 tests), including cross-connection races, transaction isolation on one connection, and legal-hold enforcement.
- On 2026-12-03, the Docker image built with its frozen lockfile and started against an isolated local PostgreSQL container with synthetic credentials. The app ran as uid 1000, its container health check became healthy, the SPA deep link and asset loaded, a missing asset returned 404, and an unknown API route returned JSON 404. Public localization configuration was returned correctly, and invalid privacy/localization settings failed startup. Both containers and their dedicated network were removed.
- The Compose candidate is loopback-only; hosting location and organizational suitability remain pending approval.
