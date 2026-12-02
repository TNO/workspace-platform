# Cloudflare environment for PAX: Wrangler, authorization, staging, EU caveats

Researched 2026-12-02 from first-party Cloudflare docs only. No Wrangler command was run, no login was performed, and nothing was provisioned. Commands below are proposals for a human to approve.

## Short answer

Yes, Wrangler can do this. The user authorizes once with `wrangler login` (OAuth in a browser). After that an agent running in the same shell/profile can run Wrangler commands with that authority. Unattended automation (CI) should use a scoped API token instead.

## 1. Authorizing Wrangler

- `wrangler login` authorizes Wrangler with your Cloudflare account via OAuth and opens a browser. It uses all available scopes unless you pass `--scopes` (list them with `--scopes-list`). [Wrangler general commands](https://developers.cloudflare.com/workers/wrangler/commands/general/#login)
- Headless, remote, container or Codespaces shells: `wrangler login --device` (RFC 8628 device flow, 5-minute approval window, no localhost callback). [Wrangler general commands](https://developers.cloudflare.com/workers/wrangler/commands/general/#use-wrangler-login-without-a-local-callback-server)
- By default OAuth tokens are stored in a plaintext TOML file in the global Wrangler config directory. `--use-keyring` stores them encrypted with the key in the OS keychain; `wrangler whoami` shows where they are stored. [Wrangler general commands](https://developers.cloudflare.com/workers/wrangler/commands/general/#storing-oauth-credentials-in-the-os-keychain)
- Wrangler supports named auth profiles via the global `--profile` flag. [Wrangler general commands](https://developers.cloudflare.com/workers/wrangler/commands/general/)
- For non-interactive use Cloudflare directs you to API tokens (`CLOUDFLARE_API_TOKEN` plus `CLOUDFLARE_ACCOUNT_ID`). [Wrangler general commands](https://developers.cloudflare.com/workers/wrangler/commands/general/#login), [System environment variables](https://developers.cloudflare.com/workers/wrangler/system-environment-variables/#supported-environment-variables)

## 2. API token alternative and least privilege

- In CI, Wrangler needs an API token and account ID because `wrangler login` is interactive. Create an Account API token and scope it to only the account you deploy to. Store both values as CI secrets, never in the repo. [GitHub Actions guide](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/#1-authentication)
- Cloudflare's example starts from the "Edit Cloudflare Workers" template and recommends narrowing account and zone resources as far as possible. [GitHub Actions guide](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/#api-token)
- Individual permission groups exist, for example D1 Read/Edit, Workers Scripts Read/Edit, Workers R2 Storage Read/Edit. Build per-environment tokens from the smallest set needed. [API token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)
- Suggested split (inference from the above): a staging token and a separate production token, so a staging leak cannot touch production.

## 3. Local development vs remote resources

- `wrangler dev` runs Worker code locally (Miniflare/`workerd`) and by default binds to local simulated resources. [Local development](https://developers.cloudflare.com/workers/local-development/#defaults)
- D1 local sessions are separate from production data. Setting `"remote": true` on a D1 binding makes the local Worker use the real database, and changes made to a remote database cannot be undone. [D1 local development](https://developers.cloudflare.com/d1/best-practices/local-development/)
- `wrangler dev --local` disables all remote bindings. [Local development](https://developers.cloudflare.com/workers/local-development/#bindings-during-local-development)
- Pair remote bindings with a dev/staging environment so they never point at production resources. [Local development: remote bindings and environments](https://developers.cloudflare.com/workers/local-development/#integration-with-environments)
- Miniflare is not a hardened sandbox; do not run untrusted Worker code with it directly on your machine. [Local development](https://developers.cloudflare.com/workers/local-development/#security-considerations)

Recommendation: day-to-day PAX development stays fully local (no login needed). Use remote bindings only against staging.

## 4. Safe staged shape for PAX

1. **local**: `wrangler dev`, local D1, `.dev.vars`/`.env` secrets (git-ignored). Nothing remote. [Local development](https://developers.cloudflare.com/workers/local-development/), [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/#local-development-with-secrets)
2. **staging**: a persistent Wrangler environment (`env.staging`), deployed as a separate Worker named `<name>-staging`. Wrangler environments are meant for persistent staging/development Workers. [Environments](https://developers.cloudflare.com/workers/wrangler/environments/)
3. **production**: `env.production`, deployed from CI with a production-only token.

Key facts when writing the config:

- Bindings and `vars` are non-inheritable: declare them explicitly per environment, with separate D1 databases (and any KV/R2) for staging and production. [Environments](https://developers.cloudflare.com/workers/wrangler/environments/#non-inheritable-keys-and-environments)
- Select the environment with `--env`/`-e` or `CLOUDFLARE_ENV`; the flag wins. [Environments](https://developers.cloudflare.com/workers/wrangler/environments/)
- If you want a URL per branch or pull request, Cloudflare points to Previews rather than environments. [Environments](https://developers.cloudflare.com/workers/wrangler/environments/)
- Deploy automation: GitHub Actions with `cloudflare/wrangler-action` using `apiToken` and `accountId` secrets. [GitHub Actions guide](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/#github-actions)

## 5. Secrets

- Use Worker secrets (encrypted bindings), not `vars`. `vars` are not encrypted and the docs say not to put sensitive data in the Wrangler config. [Environment variables](https://developers.cloudflare.com/workers/configuration/environment-variables/), [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/#local-development-with-secrets)
- Local: `.dev.vars` or `.env` (pick one) next to the Wrangler config; add `.dev.vars*` and `.env*` to `.gitignore`. Per-environment files `.dev.vars.<env>` / `.env.<env>` exist. [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/#local-development-with-secrets)
- Declare required secret names with the `secrets.required` config property so missing ones warn. [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/#local-development-with-secrets)
- Account-level sharing is available through Secrets Store (beta). [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- Deployed per-Worker secrets are managed with Wrangler's `secret` commands (including `secret bulk`). [Wrangler Workers commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/)
- Never paste secret values into chat. The human should enter them via the interactive prompt or CI secret store.
- Wrangler's own system variables (`CLOUDFLARE_API_TOKEN` etc.) may live in `.env`; keep that file out of git too. [System environment variables](https://developers.cloudflare.com/workers/wrangler/system-environment-variables/)

## 6. EU / data-residency caveats

- D1 jurisdiction `eu` makes the database itself run and persist data only in the EU. It can only be set at creation (`wrangler d1 create <name> --jurisdiction=eu`), cannot be added later, and overrides a location hint. [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/#restrict-database-to-a-jurisdiction)
- Read replicas, if enabled, stay inside the jurisdiction. [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/#read-replica-locations)
- A location hint such as `weur` is only a preference, not a guarantee; it is not a legal residency control. [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/#provide-a-location-hint)
- **Do not infer Worker processing location from D1 location.** Cloudflare states that Workers can still access a jurisdiction-constrained D1 database from anywhere in the world; the constraint only governs where the database runs and persists. [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/#restrict-database-to-a-jurisdiction)
- By default Workers run in the data center closest to the request. [Placement](https://developers.cloudflare.com/workers/configuration/placement/) Placement settings are documented as latency optimization toward a backend, not as a residency control. [Placement](https://developers.cloudflare.com/workers/configuration/placement/)
- To control where Cloudflare responds to requests, Cloudflare points to Regional Services (part of the Data Localization Suite, which must be purchased and enabled by the account team). [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/#restrict-database-to-a-jurisdiction), [DLS FAQ](https://developers.cloudflare.com/data-localization/faq/)
- DLS compatibility matrix: Regional Services is compatible with Workers deployed on a Zone and Durable Objects, not compatible with `workers.dev`, Workers KV, Workers AI, Vectorize or Smart Placement; D1 is marked not applicable to Regional Services. Customer Metadata Boundary has restrictions (D1 jurisdictional restrictions not supported; Workers logs/analytics unavailable outside the US region under CMB, use Logpush). [Product compatibility](https://developers.cloudflare.com/data-localization/compatibility/)
- With Regional Services, requests from outside the region are forwarded encrypted to an in-region data center, adding latency; it does not support HTTP/3. [DLS FAQ](https://developers.cloudflare.com/data-localization/faq/)
- Cloudflare says its services are designed to satisfy GDPR even without DLS. Whether that meets PAX's legal requirements is a decision for the data owner, not something these docs settle. [DLS FAQ](https://developers.cloudflare.com/data-localization/faq/)

Implication for PAX: create D1 with `--jurisdiction=eu`, serve from a zone custom domain (not `workers.dev`), and decide explicitly whether Regional Services/DLS is required before claiming EU-only processing. Use the same jurisdiction for staging so staging data does not leave the EU either.

## 7. Proposed human-approved sequence (not executed)

1. Human: `wrangler login --scopes <minimal list>` (consider `--use-keyring`); `wrangler whoami` to confirm the account.
2. Agent (after approval): `wrangler d1 create pax-staging --jurisdiction=eu` and `pax-prod --jurisdiction=eu`; record IDs in the per-environment config.
3. Agent: apply migrations to staging only, with explicit `--env staging` and review before each run.
4. Human: set secrets per environment; create separate staging and production CI tokens.
5. Decide on DLS/Regional Services before production go-live.

## Gaps

- Exact OAuth scope names were not enumerated; `wrangler login --scopes-list` shows them.
- The minimum token permission set for PAX (D1 Edit, Workers Scripts Edit, plus any route/zone permissions) depends on the final bindings; verify against the permissions list.
- Wrangler `d1` and `secret` command pages were referenced but not read in full.
- No Cloudflare doc found stating Worker processing is pinned to a region by D1 jurisdiction; the D1 docs state the opposite.
