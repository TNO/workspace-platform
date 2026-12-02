# 0002 Contracts, local provider, and demo

Status: done
Priority: high
Subsystem: contracts
Depends on: 0001
Owner: unassigned
Agent: Copilot

## Context
Define the framework's domain-neutral browser contracts and local-only implementation before managed storage or consumer integrations depend on them.

## Acceptance Criteria
- Contracts expose a versioned workspace envelope with metadata and opaque JSON content, without consumer-specific domain types or server implementation.
- Demo works offline with local browser storage and has no runtime network dependency.
- Local provider supports export, import, reset, and versioned migration with backup/validation before mutation.
- Automated tests cover offline operation, migration, and lossless round-trip of representative data.

## Implementation Notes
- Preserve standalone GitHub Pages consumers. Keep browser package dependencies public and independently buildable.
- Do not add managed offline sync, background cloud caching, or silent local fallback.

## Agent Notes
- 2026-12-01: The local-provider API and demo browser flow were approved as test seams. Added domain-neutral workspace/document contracts, a versioned browser-storage provider with validated imports, migration backups, reset backups, and export; the offline demo uses only local storage.
- 2026-12-02: Added a consumer-supplied `schemaVersion: 3` crime-script adapter in the demo. It preserves the full source model as opaque workspace content, including shared taxonomies and metadata. The user confirmed the workspace envelope should stay simple and domain-neutral. No crime-script domain types were added to the contracts package.
- Validation: provider and adapter tests cover offline operation, valid/invalid imports, version migration, backup/reset, and lossless representative crime-script round-trip. Workspace lint, typecheck, tests, and builds pass. Browser check confirmed the standalone page and file import persistence; external deployment and identity provisioning remain out of scope.
