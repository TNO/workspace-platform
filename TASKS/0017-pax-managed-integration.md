# 0017 PAX managed integration

Status: done
Priority: medium
Subsystem: consumer
Depends on: 0004, 0005, 0006, 0007, 0008, 0011
Owner: unassigned
Agent: unassigned

## Context
Add an opt-in managed mode for PAX while retaining its standalone editor and local workflow.

## Acceptance Criteria
- Same editor source supports standalone and managed providers with explicit mode selection.
- Managed mode uses immutable taxonomy snapshots, classification/dependency checks, federation permissions, and conflict UI.
- Revocation and workspace switch clear managed in-memory content; no cloud content is persisted in browser cache.
- Tests cover role-based access, classification, sharing, and conflict/revocation behavior.

## Implementation Notes
- No automatic LLM, analytics, or third-party transmission. Managed mode is for synthetic/non-sensitive Pilot data only until approved.

## Agent Notes
- Blocked on 0007, 0008, and 0011, and because the PAX consumer repository/schema is not configured in this workspace.
- Update: 0007 now covers only generic publication and is done. Remaining blockers are 0008, 0011, and access to the PAX consumer/schema for its integration-specific criteria.
- 2026-12-04: User agreed on a separate `pax-workspace` composition repository, using pinned/tested versions of `TNO/crime_scripts` and `TNO/workspace-platform`; PAX-specific Auth0 and Cloudflare configuration belong to that deployment. Sign in once and present authorized scripts across accessible workspaces, enforcing each workspace's and document's permissions separately. Per-script documents and versioned taxonomy snapshots were selected; taxonomy visibility and dependency handling still need design. The existing staging instance is not authorized for migration or replacement by this decision.
- 2026-12-04: Created private repository `TNO/pax` for composition at the user's request. It has not yet been registered locally or configured to consume the two source repositories.
- 2026-12-04: Composition is now configured and pushed on `pax-composition-foundation` at `7aa1d7345471595e5d0f9794c26e2e0589071874`; standalone integration is complete. Managed-mode implementation and the taxonomy visibility/dependency decisions remain open; the composition foundation is not a managed deployment.
- 2026-12-04: User chose one instance-wide taxonomy catalogue to support reuse
  across workspaces. Active workspace members can read it; any workspace
  administrator may edit it. Script revisions pin immutable catalogue versions
  and script permissions remain separate. Related-script links remain present
  when targets are deleted or inaccessible, showing an indistinguishable
  unavailable state without revealing target metadata. Catalogue storage,
  versioning, dependency validation, and deployment integration remain to be
  designed and implemented; no deployment or publication is authorized.
- 2026-12-05: Resumed implementation. PAX adapter exports opaque managed
  catalogue/script revision helpers; workspace-platform is adding the
  instance-scoped catalogue store and authorization seam. No deployment,
  publication, or push.
- 2026-12-05: Added the generic instance catalogue storage/API contract. Reads
  require active membership; publication requires any workspace owner/admin,
  appends an immutable version, and compares the expected current version.
  Workspace migration deliberately refuses active catalogues until a separate
  explicit catalogue reconciliation workflow exists. PAX managed editor/UI,
  revocation/cache handling, and deployment integration remain incomplete.
- 2026-12-06: Local `TNO/pax` composition commit `d4ce57e` pins managed PAX
  document, catalogue, grant, and sharing changes. Its synthetic in-process API
  integration test covers catalogue, CAS, grants, sharing, and revocation;
  source tests, typechecks, and the GUI build passed. The PAX session reports
  that real deployment OIDC callback configuration remains untested. The
  changes have not been pushed or deployed; the online staging instance does
  not yet contain this integration. The platform API has no grant-list
  endpoint, so grant operations require an exact issuer and subject.
- 2026-12-06: Local composition commit `a77797a` adds remote-access
  revalidation for open documents, including received shares. Access loss
  clears managed content; checks run every 30 seconds while the document is
  open, subject to browser scheduling and network availability. The PAX
  synthetic integration and GUI tests pass. Deployment and real OIDC callback
  verification remain separate, approval-gated work.
