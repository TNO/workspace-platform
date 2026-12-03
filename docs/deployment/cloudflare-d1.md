# Cloudflare Worker and D1 template

This is an optional per-instance template, not an approved deployment. Nothing here provisions a resource. Use a separate hostname, Worker, D1 database, OIDC configuration and cursor secret for each consumer and environment.

## Local checks

After the workspace dependencies are installed:

```sh
pnpm --filter @workspace-platform/platform build
pnpm exec tsx --test tests/cloudflare-worker.test.ts tests/d1-storage.test.ts
pnpm exec wrangler deploy --dry-run --config apps/cloudflare/wrangler.toml --outdir .local/cloudflare-build
```

The dry run bundles locally; it does not deploy. The checked-in D1 ID is a nonfunctional placeholder. `nodejs_compat` is required for the existing cryptography and cursor implementation. The Worker entry imports the common API and D1 adapter, not the Node server, PostgreSQL driver or `node:sqlite`; the browser application does not import the Worker or D1 provider.

For local HTTP development, copy `apps/cloudflare/.dev.vars.example` to the ignored `apps/cloudflare/.dev.vars`, replace the examples with **test-only** values and provide a random local cursor secret, then run `pnpm exec wrangler dev --local --config apps/cloudflare/wrangler.toml`. Local D1 state is separate from remote D1. The Worker does not automatically migrate a database: initialize it explicitly through an approved operator workflow using `createD1Storage(binding).migrate()` before invoking authenticated storage operations. The shared operator CLI's local-D1 wiring is tracked separately; until available, use the local D1 contract tests for migrations. Never set a D1 binding to `remote = true` for a local test.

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

No regional services, data residency, logs, backups, identity-provider traffic, or contractual coverage has been configured or verified for a real instance. Approved remote staging, actual EU processing/transfer verification, privacy and organizational decisions, and Pilot acceptance remain pending. Do not interpret these local tests or provider documentation as legal, organizational, or Pilot approval.
