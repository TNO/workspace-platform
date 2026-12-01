# 0012 PostgreSQL, Node, and Docker

Status: open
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
- Not started.
