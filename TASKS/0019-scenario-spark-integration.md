# 0019 Scenario Spark integration

Status: blocked
Priority: medium
Subsystem: consumer
Depends on: 0002, 0016
Owner: unassigned
Agent: unassigned

## Context
Adopt the same browser SDK in Scenario Spark after PAX validates the consumer integration approach.

## Acceptance Criteria
- Independent deployment uses its own instance resources and the shared SDK without introducing cross-app runtime dependencies.
- Existing offline mode, CLI, import/export/reset, and localization remain functional.
- Scenario Spark boxes/personas remain consumer-owned types; server package does not encode them.
- Regression tests verify independent deployment and no runtime network requirement in standalone mode.

## Implementation Notes
- Scenario Spark is the second consumer. Do not add inter-instance federation or shared user accounts.

## Agent Notes
- Blocked on 0016: PAX has not validated the consumer integration approach, and its repository is not configured in this workspace.
- 2026-12-04: PAX standalone integration is complete and `TNO/scenario-spark`
  is configured. Research found Scenario Spark stores potentially large models
  asynchronously in IndexedDB; the current local provider requires synchronous
  Storage. An async provider boundary is needed to preserve its capacity and
  durability before safe adoption. No consumer changes or deployment were made.
- User chose to defer Scenario Spark integration rather than add the async
  provider now.
