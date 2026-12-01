# 0002 Contracts, local provider, and demo

Status: open
Priority: high
Subsystem: contracts
Depends on: 0001
Owner: unassigned
Agent: unassigned

## Context
Define the framework's domain-neutral browser contracts and local-only implementation before managed storage or consumer integrations depend on them.

## Acceptance Criteria
- Contracts expose the logical workspace/document model without consumer-specific domain types or server implementation.
- Demo works offline with local browser storage and has no runtime network dependency.
- Local provider supports export, import, reset, and versioned migration with backup/validation before mutation.
- Automated tests cover offline operation, migration, and lossless round-trip of representative data.

## Implementation Notes
- Preserve standalone GitHub Pages consumers. Keep browser package dependencies public and independently buildable.
- Do not add managed offline sync, background cloud caching, or silent local fallback.

## Agent Notes
- Not started.
