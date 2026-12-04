# 0016 PAX standalone refactor

Status: done
Priority: medium
Subsystem: consumer
Depends on: 0002
Owner: unassigned
Agent: Copilot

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
- 2026-12-04: PAX is available as `TNO/crime_scripts`; standalone refactor delegated to an isolated PAX session. User chose one PAX codebase, GitHub Pages standalone, and same-origin managed deployment with per-script documents and versioned taxonomy snapshots. Shared-package availability and the managed taxonomy/permission design remain to be resolved; no package publication or deployment is authorized.
- 2026-12-04: PAX branch `pax-standalone-storage`, commit `706872b27bc3ebeece5dc03d20380ee84d07645a`, introduces a model-storage seam and regression tests without changing storage keys or migrating data. GUI typecheck, 173 tests (one skipped), Pages build, core/generator tests and typechecks passed. This does not yet adopt the shared provider, back up and validate existing-data migration, or establish end-to-end offline browser operation. Both framework packages are private, unpublished, and unavailable on the platform's remote default branch; agree a reproducible dependency distribution path before completing adoption.
- 2026-12-04: User agreed to a separate `pax-workspace` composition repository consuming pinned versions of the existing PAX and workspace-platform repositories, with tested automated updates. Keep editor code in PAX and generic infrastructure in workspace-platform. The PAX session continues independent migration-backup and offline-browser work; actual shared-provider integration still needs a reproducible dependency path.
- 2026-12-04: PAX branch `pax-standalone-storage` commit `c35d02f3d8ed9125cddc2c7f6daeea59d2fd5d95` adds validated schema migration and a verified, versioned local history before changed data is replaced, including preview data. GUI typecheck and 183 tests passed (one skipped), as did Pages build and core/generator tests/typechecks. A browser check showed migration, backup and browsing with networking disabled after load; a cold offline reload timed out. Shared-provider adoption and full offline-start behavior remain unverified; the implementation is committed in the separate PAX worktree, not merged or deployed.
- The local provider now exposes validated ordinary `write` operations without overwriting import or migration backups; unread legacy or corrupt storage cannot be overwritten. PAX still cannot consume the private TypeScript-source packages directly: a pinned Git subdirectory retains the `workspace:*` dependency and Node's type-stripping runner rejects TypeScript in `node_modules`. A reproducible JavaScript-and-declarations distribution and PAX-specific migration integration remain necessary; no package publication has been authorized.
- 2026-12-04: PAX branch `pax-standalone-storage` at `ede37942ee90321bc0908b5a3b4b6e6e61a1d891` uses the real local provider, retains validated legacy/preview recovery backups, and builds pinned public framework source into JavaScript and declarations without runtime network access. The service worker caches only public app-shell assets and bundled starter data; Chrome verified cold offline startup after an initial online install, navigation, migration recovery, and starter import. Guide media remains online-only. The pushed `TNO/pax` composition branch `pax-composition-foundation` at `7aa1d7345471595e5d0f9794c26e2e0589071874` pins both source commits and passed clean staged-artifact integration. No package publication or deployment occurred.
