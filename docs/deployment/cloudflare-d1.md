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

All requests invoke the Worker first. `/api` and `/api/*` go to the common Hono API, with unknown routes returned as JSON 404 even for browser navigation. Existing assets are served through the static binding; extensionless application routes, including `/admin/`, fall back to `index.html`; missing file-like paths remain 404. Same-origin API and static handling requires the instance's actual route/hostname to be configured during separately approved provisioning.

## Jurisdiction evidence and outstanding acceptance

First-party documentation checked 2026-12-03:

- [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/#restrict-database-to-a-jurisdiction) states that an `eu` jurisdiction restricts where the **database runs and persists data**, can only be selected at database creation, and keeps read replicas in that jurisdiction. A `weur` location hint is not a guarantee. Workers can access jurisdiction-constrained databases from anywhere; D1 jurisdiction does **not** locate Worker execution.
- [Regional Services](https://developers.cloudflare.com/data-localization/regional-services/) states that it regionalizes HTTPS decryption and application-layer processing, including Worker scripts, for configured traffic; Cloudflare describes it as an Enterprise add-on. [Product compatibility](https://developers.cloudflare.com/data-localization/compatibility/) lists Workers deployed on a zone as compatible with Regional Services, `workers.dev` as incompatible, D1 as not applicable to Regional Services, and separate restrictions for Customer Metadata Boundary and D1 jurisdictional restrictions. These controls are distinct and must be checked together for the proposed account and route.
- [D1 local development](https://developers.cloudflare.com/d1/best-practices/local-development/) says local D1 uses a separate local environment; remote bindings access the real database and are not reversible local tests.

Regional Services and contractual coverage have not been configured or accepted for production. The staging record below establishes an EU database and explicitly permitted global Worker processing, not EU-only end-to-end processing. Privacy/organizational decisions and production or Pilot acceptance remain separate.

## Approved staging record (2026-12-03)

- URL: <https://workspace-platform-staging.tno-user-management.workers.dev/admin/>.
- Dedicated Worker/database name: `workspace-platform-staging`. `wrangler d1 info workspace-platform-staging --json` confirms `jurisdiction: eu`, region `EEUR`, and disabled read replication.
- The user authorized creation in the existing account and global Worker execution for synthetic-data staging. HTTPS request contents, including JSON bodies, can be processed outside the EU before database access. `workers.dev` is not an EU-only Worker route.
- Instance configuration is ignored at `.local/cloudflare-staging/wrangler.toml`. Cursor and explicit platform-administrator configuration are Worker secrets, not committed values. Privacy operators remain empty and destructive retention remains disabled.
- Auth0 uses the existing development SPA and API audience. Staging callback/origin/logout URLs were added without removing localhost URLs; the retired staging hostname was removed after the account subdomain was renamed. The existing explicit administrator configuration was recorded in the staging deployment-configuration audit.

For an already approved, isolated staging target, initialize/migrate and exercise the real database through Wrangler's remote binding:

```sh
pnpm exec tsx scripts/verify-d1-staging.ts \
  .local/cloudflare-staging/wrangler.toml --confirm-remote-staging
```

The verifier requires staging Worker/database names and an explicitly remote `DB` binding. It creates uniquely named synthetic identities/workspaces, checks profile registration/synchronization, races two document writers, forces an audit-insert failure to verify atomic rollback, and verifies grant revocation. Test records are retained for staging inspection; its temporary trigger is removed in `finally`. It never transfers local workspaces or consumer data.

Remote checks also cover public configuration, application/callback routes, authenticated-route rejection, JSON API 404, and missing-asset 404. Native browser profile synchronization must be checked as part of deployment acceptance; the real Worker check caught the missing `fetch_redirect_error` flag that Node-only tests did not.

The native browser check passed a fresh Auth0 sign-in, successful profile synchronization, and creation of `Staging happy-path test` with the signed-in user as owner/manager. It also imported one synthetic JSON item, opened it in the generic app with the assigned role, and saved revision 2 without alerts or unsaved edits. No diagnostic headers or token/profile logging remain in the deployed Worker.

### Auth0 branding

The development tenant hostname is generated by Auth0; it is not the platform's public application address. A branded Auth0 custom domain requires a DNS name the operator controls, Auth0 verification and matching OIDC configuration. Do not silently change `OIDC_ISSUER`: platform identities are keyed by issuer and subject, so existing identities and memberships need an explicit migration plan. A `workers.dev` account prefix does not provide control over the DNS records required for an Auth0 custom domain.
