# 0022 Document review and comments

Status: done
Priority: medium
Subsystem: documents
Depends on: 0005, 0006
Owner: Copilot
Agent: Copilot

## Context
Workspace users need to review documents and comment on individual items. The framework must remain independent of consumer-owned document formats such as crime scripts or morphological boxes.

## Acceptance Criteria
- Authorized users can add and read comments associated with a document and, where applicable, a specific item without embedding a consumer-specific schema.
- Authorization is rechecked at the server boundary; comments must not expose inaccessible document content.
- Reviews and comments do not grant editing, sharing, or cross-workspace access.
- The public API and relevant user-facing workflows are tested.

## Agent Notes
- 2026-12-02: User requested reading and reviewing documents, including commenting on individual items. Decide the generic item-reference and review semantics before implementing; do not assume PAX-specific fields.
- 2026-12-04: User chose to allow anyone authorized to read a document to add comments. Item references are opaque, consumer-owned values; comments must not grant further access.
- 2026-12-04: Comments apply to the exact revision the author can read, so a private draft cannot leak through a published revision. For now, only authorized members of the source workspace can comment; federated recipients cannot.
- 2026-12-04: User revised the federation decision: authorized recipients in other workspaces may also comment on shared documents. Comments remain revision-scoped and visible only to authorized readers of that revision.
- 2026-12-04: User chose to keep retention based on document edits; posting a comment does not extend the inactivity period.
- 2026-12-04: Implemented revision-scoped comments, authorized federation, bounded API and editor UI. Migration preserves comments and accepts schema-10 backups; retention purge removes them. D1 authorization is checked in the same read as comments and guarded at write commit; provider, migration and desktop/mobile browser regressions cover access changes and recovery.
