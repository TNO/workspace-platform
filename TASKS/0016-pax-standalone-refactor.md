# 0016 PAX standalone refactor

Status: blocked
Priority: medium
Subsystem: consumer
Depends on: 0002
Owner: unassigned
Agent: unassigned

## Context
Adopt the shared local contract in PAX without breaking its existing public Pages and offline use.

## Acceptance Criteria
- Existing Pages deployment, local data, import/export/reset, CLI, and localization behavior are preserved.
- No runtime API/network dependency is introduced in standalone mode.
- Migration is versioned, backed up, and validated before replacing local data.
- Regression tests cover representative existing PAX data and offline operation.

## Implementation Notes
- PAX is the first real consumer. Framework generic packages must not absorb PAX-specific domain models.

## Agent Notes
- Blocked because the PAX repository and representative PAX data/schema are not configured in this workspace; migration cannot be verified without the consumer.
