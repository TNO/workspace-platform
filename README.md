# workspace-platform

A backend workspace creation for authN and authZ users, so a Single Page App can have a collaborative environment too.

## Project direction

`workspace-platform` is a reusable framework, not a shared SaaS. Each consumer owns and operates its own hostname, runtime, database, identity configuration, secrets, administrators, backups, audit records, and releases. There is no shared user directory or runtime dependency between consumer instances. Federation is limited to workspaces within one instance; inter-instance federation is deferred.

The framework preserves standalone public GitHub Pages and offline consumers. Standalone and managed deployments use the same frontend source; standalone mode has no runtime API dependency. Consumer repositories retain ownership of their domain models and adapters, and server code is not included in public browser packages.

## Development

Requirements: Node.js 22.5+ and pnpm 10+.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Wrangler is a project-local development dependency and can be run with `pnpm exec wrangler`. This enables the CLI only; the D1 Worker configuration and Cloudflare resources remain part of task 0011 and are not created by this setup.

The demo runs without an API: it imports and exports versioned workspace JSON in browser storage, retains backups before replacement or reset, and can accept consumer-supplied import adapters. Its crime-script adapter preserves the complete `schemaVersion: 3` model as opaque workspace content without adding crime-script types to the framework contract. No deployment, identity tenant, paid resource, or package publication is configured by this repository.

The local JSON envelope is intentionally small; `content` is opaque to the framework and may contain a crime-script model, morphological boxes, or another consumer-owned collection:

```json
{
  "schemaVersion": 1,
  "workspaces": [
    {
      "id": "research",
      "name": "Research",
      "description": "Optional workspace description",
      "version": 1,
      "content": { "items": [] }
    }
  ]
}
```

## Managed API foundation

The API exposes an injectable Hono router via `createWorkspaceApi({ storage, verifier, cursorSecret })`; this repository does not configure an HTTP listener, identity tenant, or deployment. Configure the OIDC verifier with a trusted issuer, audience, and HTTPS JWKS URL. The cursor secret must be at least 32 bytes and is deployment-managed; rotating it invalidates existing sync cursors.

The managed routes cover workspace creation and metadata, membership/invitation management, document saves and deletion, publication, and snapshot/delta sync under `/api/v1/`. Document writes use per-document revisions and mutation IDs; access is rechecked in the SQLite transaction. Invitation secrets are returned only on creation, stored as hashes, and never written to audit entries. The standalone demo continues to use browser storage without these routes.

In-instance federation is opt-in. Workspace owners can list workspace metadata in the directory and offer published documents to another workspace; recipient administrators must accept before members can read them. Recipient administrators can request documents from listed workspaces, but source-owner approval and recipient acceptance are still required. Received documents are read-only references to the current published revision; withdrawal or revocation removes access. They are separate from the workspace snapshot and delta feed: clients must refetch `/api/v1/workspaces/:workspaceId/received` to observe source updates or withdrawals and discard stale copies. An owner may explicitly allow an independent fork, which survives revocation. No received document can be re-shared directly.

## Decisions and security

- Architecture decisions: [`docs/adr/`](docs/adr/)
- Initial threat model: [`docs/security/threat-model.md`](docs/security/threat-model.md)
- Implementation backlog and dependencies: [`TASKS/README.md`](TASKS/README.md)

Security and compliance controls are design requirements, not verified claims. Do not use real or restricted data, or deploy a managed environment, until the relevant organizational approvals and evidence are in place.
