# 0022 Document review and comments

Status: open
Priority: medium
Subsystem: documents
Depends on: 0005, 0006
Owner: unassigned
Agent: unassigned

## Context
Workspace users need to review documents and comment on individual items. The framework must remain independent of consumer-owned document formats such as crime scripts or morphological boxes.

## Acceptance Criteria
- Authorized users can add and read comments associated with a document and, where applicable, a specific item without embedding a consumer-specific schema.
- Authorization is rechecked at the server boundary; comments must not expose inaccessible document content.
- Reviews and comments do not grant editing, sharing, or cross-workspace access.
- The public API and relevant user-facing workflows are tested.

## Agent Notes
- 2026-12-02: User requested reading and reviewing documents, including commenting on individual items. Decide the generic item-reference and review semantics before implementing; do not assume PAX-specific fields.
