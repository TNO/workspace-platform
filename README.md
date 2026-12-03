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

For the managed editor's browser regressions, install Chromium once with
`pnpm exec playwright install chromium`, then run `pnpm test:browser`.
The suite starts its own UI on port 5180 and routes browser API requests through
the real Hono handlers with an isolated in-memory SQLite database per test.
Synthetic identities and an intercepted OIDC provider keep the tests independent
of Auth0, `.env`, the local API, and existing user data. Desktop/light and
mobile/dark cases cover advisory presence, conflict comparison and explicit
resolution, in-flight edits, revocation, and safe access/role refresh.
They do not test the live Auth0 service. CI installs Chromium and runs this suite.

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

The API exposes an injectable Hono router via `createWorkspaceApi({ storage, verifier, cursorSecret })` and a loopback-only development HTTP listener. Configure the OIDC verifier with a trusted issuer, audience, and HTTPS JWKS URL. The cursor secret must be at least 32 bytes and is deployment-managed; rotating it invalidates existing sync cursors.

The managed routes cover workspace creation and metadata, membership/invitation management, document saves and deletion, publication, and snapshot/delta sync under `/api/v1/`. Document writes use per-document revisions and mutation IDs; access is rechecked in the SQLite transaction. Invitation secrets are returned only on creation, stored as hashes, and never written to audit entries. The standalone demo continues to use browser storage without these routes.

In-instance federation is opt-in. Workspace owners can list workspace metadata in the directory and offer published documents to another workspace; recipient administrators must accept before members can read them. Recipient administrators can request documents from listed workspaces, but source-owner approval and recipient acceptance are still required. Received documents are read-only references to the current published revision; withdrawal or revocation removes access. They are separate from the workspace snapshot and delta feed: clients must refetch `/api/v1/workspaces/:workspaceId/received` to observe source updates or withdrawals and discard stale copies. An owner may explicitly allow an independent fork, which survives revocation. No received document can be re-shared directly.

## Test the localhost happy path

The managed platform is separate from the offline demo and uses real Auth0
authorization-code/PKCE login. Passwords stay with Auth0; access tokens stay in
memory and are not persisted. No refresh token is requested. Auth0 may show its
consent screen on localhost. This is authorization consent, not workspace
registration. A first-party SPA can skip consent on a verifiable HTTPS callback
when the API's **Allow Skipping User Consent** setting permits it; localhost and
loopback callbacks can still require protective confirmation. Other local users
may see it too. See [Auth0's consent guidance](https://auth0.com/docs/get-started/applications/third-party-applications/user-consent-and-third-party-applications).

1. Copy `.env.example` to `.env` and configure an Auth0 tenant hostname, a public
   SPA client ID, and an RS256 API audience. Do not configure a SPA client secret.
   Register `http://127.0.0.1:5176/callback` as the callback, and
   `http://127.0.0.1:5176` as the allowed CORS/web origin. Enable the intended
   login connection for the SPA. Use authorization-code grant and no refresh
   tokens.
2. In separate terminals at the repository root, run `pnpm dev:api` and
   `pnpm dev:platform`. Use Node 22.19+ for the native environment-file loader.
   Open **http://127.0.0.1:5176/**; do not substitute `localhost` without also
   changing the Auth0 callback/origins.
3. Log in, create a workspace, and select it. Its creator is automatically the
   owner/manager. The default development profile permits authenticated-user
   workspace creation. `WORKSPACE_CREATION_POLICY=platform-admin` restricts it
   to explicitly configured platform administrators.
4. Optionally import JSON. An array imports one draft per entry, atomically;
   an object stays intact as one document. Imports are limited to 100 documents
   and the UI accepts files below 1 MB. Consumer-specific crime-script and Spark
   adapters are not part of this test screen: do not split shared taxonomy or
   other resource references manually.
5. Choose **Open generic app**, log in through the same Auth0 configuration, and
   select the workspace. Auth0 SSO may skip password entry; tokens are never
   passed between views in URLs or browser storage. Roles are loaded from
   `/api/v1/me`, not trusted from client claims.

SQLite data is persisted at `.local/workspaces.sqlite`. `.env` and `.local/` are
ignored by Git. Without `CURSOR_SECRET`, the development server generates a new
secret on every restart and warns that existing cursors will expire.

The platform and generic app use mithril-materialized 5.1.0. The top-right avatar
opens the account menu with account details, workspace roles, administration
navigation where authorized, and the **Light / System / Dark** selector.
Theme preferences persist locally; System follows the operating system.

### Administration and account navigation

Open **http://127.0.0.1:5176/admin/** directly, or use **Administration** from the
platform, generic app, or account menu. The administration area provides searchable,
paginated user and workspace lists, workspace membership roles/status, role
assignment/removal, and workspace creation with initial-manager assignment.
Workspace owners cannot be reassigned here, and existing last-admin safeguards
remain enforced.

Platform administrators see all users and workspaces known to this instance.
Workspace owners/admins see only their managed workspaces and their users; even
user workspace counts and filtering stay within that scope. Neither scope
implicitly grants private document access. Instance users are not a copy of
the Auth0 tenant's user directory.

Configure platform administrators explicitly in ignored server-side `.env`:
`PLATFORM_ADMIN_SUBJECTS=["your-auth0-account-id"]`. IDs are matched with the
configured OIDC issuer; browser claims cannot assign this role. Stop the API and
apply bootstrap or changes explicitly with
`pnpm dev:api --apply-administration-configuration` from an authorized
operating-system account. The command records that OS account, action, outcome,
configuration and time in `administration_configuration_audit`; ordinary
`pnpm dev:api` restarts accept only previously audited configuration. OS-account
attribution identifies the executing operator/service account, not a browser user.
Membership changes retain their
authenticated actor in the workspace audit. The first visitor is never promoted.
With `WORKSPACE_CREATION_POLICY=platform-admin`, only these administrators can
create workspaces. Without it, the localhost development behavior is preserved.

Consumers such as PAX can link to `/admin/?workspace=<encoded-workspace-id>`
on their instance's platform hostname. Sign-in returns to that workspace's
administration view, and authorization is rechecked by the API. `/account/`
shows the signed-in user's account details and workspace roles. No access token
is passed in a navigation URL. Internal navigation and browser back/forward
preserve the in-memory signed-in session; a full page reload still requires sign-in.

Display names are editable instance profiles, not authorization identifiers.
At sign-in, the platform loads the user's name and verified email from the
configured provider's UserInfo endpoint, checking that its subject matches the
verified access-token identity. Existing chosen display names are preserved.
The account menu's **Refresh account and roles** action retries this profile sync.
Verified email can also come from the verified access-token principal.
Member rows show the name or email; account IDs appear only in expandable
details. Users without either profile field are prompted to sign in or set their
display name in Account details. This is not an Auth0 tenant-directory sync.
Registration records begin with the first authenticated `/me` visit observed by
this platform version; older identity records do not imply an Auth0 registration
date. Added dates and recorded registration dates are displayed separately.
Individual crime-script/item ownership and contribution statistics are deferred
for version 1; arbitrary collection JSON is not inspected or guessed.

### Initial ownership and editing

For imports without framework ownership, the importer becomes each document's
initial custodian (creator). Domain JSON remains unchanged: a platform creator
is not automatically a crime-script author or another domain-specific owner.
Managers should assign workspace membership first, then grant `edit` for
specific documents. An editor role alone does not permit editing someone else's
draft. Members can read published documents; private draft reads require creator
access or a grant. Administrators do not implicitly gain content access.

Use the administration membership picker for known accounts, or ask a new user
to sign in and share the account ID from the avatar menu's **Account details**.
The original test form also supports IDs from the same issuer. Then select a
document and grant that member read or edit access. Creator reassignment is not
implemented; grants delegate access without rewriting historical custody.
Publication is an explicit manager action. Received documents remain read-only.

The generic editor preserves unsaved text on a revision conflict and requires an
explicit choice before retrying against the latest revision or discarding edits.
Presence is advisory and expires after one minute. Access-change notifications
disable saving until access is refreshed. This is a development test surface,
not the complete administration SPA, PAX integration, or an approved deployment.

## Decisions and security

- Architecture decisions: [`docs/adr/`](docs/adr/)
- Initial threat model: [`docs/security/threat-model.md`](docs/security/threat-model.md)
- Implementation backlog and dependencies: [`TASKS/README.md`](TASKS/README.md)

Security and compliance controls are design requirements, not verified claims. Do not use real or restricted data, or deploy a managed environment, until the relevant organizational approvals and evidence are in place.
