# Cloudflare Worker and D1 template

This is an optional per-instance template. The template itself does not authorize or provision resources. Use a separate hostname, Worker, D1 database, OIDC configuration and cursor secret for each consumer and environment. The separately approved synthetic-data staging instance is recorded below; it is not production or Pilot approval.

## Local checks

After the workspace dependencies are installed:

```sh
pnpm --filter @workspace-platform/platform build
pnpm exec tsx --test tests/cloudflare-worker.test.ts tests/d1-storage.test.ts
pnpm exec wrangler deploy --dry-run --config apps/cloudflare/wrangler.toml --outdir .local/cloudflare-build
```

The dry run bundles locally; it does not deploy. The checked-in D1 ID is a nonfunctional placeholder. `nodejs_compat` is required for the existing cryptography and cursor implementation. `fetch_redirect_error` enables the identity module's fail-closed `redirect: 'error'` UserInfo requests at the pinned compatibility date; omitting it causes native Worker profile synchronization to fail even though Node-based handler tests pass. The Worker entry imports the common API and D1 adapter, not the Node server, PostgreSQL driver or `node:sqlite`; the browser application does not import the Worker or D1 provider.

For local HTTP development, copy `apps/cloudflare/.dev.vars.example` to the ignored `apps/cloudflare/.dev.vars`, replace the examples with **test-only** values and provide a random local cursor secret, then run `pnpm exec wrangler dev --local --config apps/cloudflare/wrangler.toml`. Local D1 state is separate from remote D1. The Worker does not automatically migrate a database: initialize it explicitly through an approved operator workflow using `createD1Storage(binding).migrate()` before invoking authenticated storage operations. The [operator CLI](migration.md) supports explicitly selected local-D1 initialization. Never set a D1 binding to `remote = true` for a local test.

## Configuration

Configure these independently for each instance:

| Variable | Purpose |
| --- | --- |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_AUDIENCE` | Required public OIDC values. Issuer must be HTTPS. |
| `OIDC_JWKS_URL`, `OIDC_USERINFO_URL` | Optional HTTPS endpoints; default to `.well-known/jwks.json` and `userinfo` relative to the issuer. Configure explicit endpoints if the issuer uses different paths. |
| `CURSOR_SECRET` | Required stable, high-entropy secret, at least 32 UTF-8 bytes. Store as a Worker secret, not a public variable or source file. |
| `PLATFORM_ADMIN_SUBJECTS` | JSON array of explicit subject strings for the configured issuer; defaults to `[]`. |
| `PRIVACY_OPERATORS_JSON` | Separate JSON array of `{ \"issuer\": \"https://.../\", \"subject\": \"...\" }` identities; defaults to `[]`. No platform administrator is implicitly a privacy operator. |
| `WORKSPACE_CREATION_POLICY` | `authenticated` (default) or `platform-admin`. |
| `UI_LOCALE`, `UI_MESSAGES_JSON` | Optional public locale (default `en`) and string-to-string dictionary (default `{}`, maximum 64 KiB). Never place secrets or personal data in the dictionary. |

Invalid security or UI configuration fails closed for API requests. `/api/v1/config` publishes only the issuer, client ID, audience and UI settings, not the cursor secret or operator lists. The Worker verifies bearer access tokens using the configured issuer, audience and HTTPS JWKS; there is no test-token bypass.

The Worker checks that its administrator list and workspace-creation policy
match an attributed database audit record before handling API requests. The
default empty list and `authenticated` policy need no initial record. For a
local D1 instance, an authorized OS account can explicitly apply other settings
using an operator policy with `allowAdministration: true` and the exact HTTPS
issuer in `trustedIssuers`:

```sh
export LOCAL_ADMIN_SUBJECTS='["example-admin-subject"]'
pnpm --silent operator apply-administration --provider d1-local \
  --database .local/d1 --d1-database-id example-database \
  --policy .local/operator-policy.json --issuer https://issuer.example/ \
  --administrators-env LOCAL_ADMIN_SUBJECTS --workspace-creation platform-admin
```

The database must already be initialized at the current schema. Match the
Worker's actual issuer, administrator list, creation policy and local D1
persistence path. Changes require an explicit command by an authorized OS
account; the audit records its OS identity, not a verified Cloudflare identity.
Stop requests during configuration changes. This command supports **local**
D1 only; do not point it at or copy it over a remote database. Before deploying
this Worker version to an existing instance, separately authorize and verify a
remote audit-record preparation and rollout plan. An absent, unattributed or
mismatched record causes API requests to fail with `configuration_error`.

All requests invoke the Worker first. `/api` and `/api/*` go to the common Hono API, with unknown routes returned as JSON 404 even for browser navigation. Existing assets are served through the static binding; extensionless application routes, including `/admin/`, fall back to `index.html`; missing file-like paths remain 404. Same-origin API and static handling requires the instance's actual route/hostname to be configured during separately approved provisioning.

## Jurisdiction evidence and outstanding acceptance

First-party documentation checked 2026-12-03:

- [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/#restrict-database-to-a-jurisdiction) states that an `eu` jurisdiction restricts where the **database runs and persists data**, can only be selected at database creation, and keeps read replicas in that jurisdiction. A `weur` location hint is not a guarantee. Workers can access jurisdiction-constrained databases from anywhere; D1 jurisdiction does **not** locate Worker execution.
- [Regional Services](https://developers.cloudflare.com/data-localization/regional-services/) states that it regionalizes HTTPS decryption and application-layer processing, including Worker scripts, for configured traffic; Cloudflare describes it as an Enterprise add-on. [Product compatibility](https://developers.cloudflare.com/data-localization/compatibility/) lists Workers deployed on a zone as compatible with Regional Services, `workers.dev` as incompatible, D1 as not applicable to Regional Services, and separate restrictions for Customer Metadata Boundary and D1 jurisdictional restrictions. These controls are distinct and must be checked together for the proposed account and route.
- [D1 local development](https://developers.cloudflare.com/d1/best-practices/local-development/) says local D1 uses a separate local environment; remote bindings access the real database and are not reversible local tests.

Regional Services and contractual coverage have not been configured or accepted for production. The staging record below establishes an EU database and explicitly permitted global Worker processing, not EU-only end-to-end processing. Privacy/organizational decisions and production or Pilot acceptance remain separate.

## Approved staging record (2026-12-03)

- URL: <https://workspace-platform-staging.tno-user-management.workers.dev/admin/>.
- Dedicated Worker: `workspace-platform-staging`. After the named-tenant migration below, its database is `workspace-platform-identity-staging`. `wrangler d1 info workspace-platform-identity-staging --json` confirms `jurisdiction: eu`, region `EEUR`, and disabled read replication. The original `workspace-platform-staging` database remains available for recovery.
- The user authorized creation in the existing account and global Worker execution for synthetic-data staging. HTTPS request contents, including JSON bodies, can be processed outside the EU before database access. `workers.dev` is not an EU-only Worker route.
- Instance configuration is ignored at `.local/cloudflare-staging/wrangler.toml`. Cursor and explicit platform-administrator configuration are Worker secrets, not committed values. Privacy operators remain empty and destructive retention remains disabled.
- Auth0 now uses the named EU development tenant described below, retaining the API audience `https://workspace-platform.local/api` (an identifier, not a network destination). The explicit administrator configuration is recorded in the deployment-configuration audit.

For an already approved, isolated staging target, initialize/migrate and exercise the real database through Wrangler's remote binding:

```sh
pnpm exec tsx scripts/verify-d1-staging.ts \
  .local/cloudflare-staging/wrangler.toml --confirm-remote-staging
```

The verifier requires staging Worker/database names and an explicitly remote `DB` binding. It creates uniquely named synthetic identities/workspaces, checks profile registration/synchronization, races two document writers, forces an audit-insert failure to verify atomic rollback, and verifies grant revocation. Test records are retained for staging inspection; its temporary trigger is removed in `finally`. It never transfers local workspaces or consumer data.

Remote checks also cover public configuration, application/callback routes, authenticated-route rejection, JSON API 404, and missing-asset 404. Native browser profile synchronization must be checked as part of deployment acceptance; the real Worker check caught the missing `fetch_redirect_error` flag that Node-only tests did not.

The native browser check passed a fresh Auth0 sign-in, successful profile synchronization, and creation of `Staging happy-path test` with the signed-in user as owner/manager. It also imported one synthetic JSON item, opened it in the generic app with the assigned role, and saved revision 2 without alerts or unsaved edits. No diagnostic headers or token/profile logging remain in the deployed Worker.

### Auth0 branding

Auth0 tenant names cannot be renamed after creation. Staging now uses the separately created EU development tenant <https://tno-user-management.eu.auth0.com/> rather than the original generated tenant. A branded Auth0 custom domain remains a separate option requiring operator-controlled DNS, Auth0 verification and matching OIDC configuration. A `workers.dev` account prefix does not provide control over the DNS records required for an Auth0 custom domain.

### Named-tenant cutover (2026-12-03)

The canonical platform URL is unchanged. The new first-party `Workspace Platform` SPA uses public-client authorization code/PKCE, with implicit and refresh-token grants disabled. Its API uses RS256 and a one-hour access-token lifetime; user-delegated access is explicitly granted to this SPA and machine-to-machine access is disabled. Google authentication is enabled. The Google connection currently uses **Auth0 development keys**, suitable for this staging check only; configure operator-owned Google OAuth credentials before production.

The operator first deployed an isolated verification Worker and initialized a new D1 database with explicit EU jurisdiction. The user authenticated and registered on that instance before any principal mapping. The existing migration planner and public storage export/stage/commit interfaces then migrated the user's one owned workspace and one synthetic document, preserving their IDs. Mapping used exact verified issuer/subject pairs, never email matching or an assumed Google subject. Historical creator, revision and audit identities remain unchanged; live ownership/membership and an explicit creator edit grant use the verified new principal. The source verifier-only workspaces were not transferred.

Remote verification confirmed an unchanged source checksum, preserved historical revisions/audit, owner and edit access, and retention of the authenticated target profile. Native browser verification on the canonical URL confirmed Google sign-in, profile synchronization, platform administration, the existing owner/manager role and revision-2 document. Saving the synthetic fixture with `tenantMigrationVerified: true` created revision 3 under the new issuer, without unsaved edits or alerts. Both encrypted pre-migration and post-cutover exports were checked; protected local recovery files are ignored by Git.

The temporary verification Worker was removed and its callback/logout/web-origin URLs removed from the new SPA. The target database remains bound to the canonical Worker. The original tenant, original D1 database and local `.env`/SQLite configuration are retained; **localhost still uses the original tenant** and has not been silently migrated. The Auth0 CLI also remains authorized for the original tenant: verify the selected tenant before any CLI mutation; new-tenant configuration for this cutover was performed in its dashboard.

Recovery configuration is saved at `.local/cloudflare-staging/wrangler.before-named-auth0.toml`; encrypted exports, the restricted identity mapping and migration receipt are under `.local/cloudflare-identity-staging/recovery/`. The export key is stored separately at `.local/identity-migration-20261203.key`; key/export/mapping files have mode `0600`. Keep them protected and retain them according to an approved backup policy. No credentials or identity subjects are committed.

The original database is now behind the verified revision-3 write. **Do not simply redeploy the old configuration or roll back the committed migration:** new writes and profile changes require an authorized reconciliation/reverse-migration plan. Preserve the current target and post-cutover export before recovery. The [operator CLI](migration.md) still does not support remote D1; this approved transfer used Wrangler's native remote bindings and the existing public storage/mapping interfaces, not an added CLI capability.
