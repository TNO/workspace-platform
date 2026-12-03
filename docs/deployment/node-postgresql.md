# Local Node and PostgreSQL deployment

This is a local deployment candidate, not an approved hosting prescription. Hosting location and suitability still require organizational approval. The example uses Docker Compose bound to loopback; it does not provision remote infrastructure.

## Configuration and secrets

Copy `.env.example` to `.env` and replace the generated placeholders. Keep `.env` out of source control and restrict access to it. Do not put credentials in the image, command-line arguments, logs, or a committed Compose file. In managed environments, provide the same values through the approved secret manager.

`DATABASE_PROVIDER` selects `sqlite` (the default) or `postgres`. PostgreSQL requires `DATABASE_URL`; set `DATABASE_SSL=require` when a certificate-verified TLS connection is required. SQLite uses `DATABASE_PATH` and is retained for local or small deployments.

The identity provider settings are `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, and `AUTH0_AUDIENCE`. The server derives the issuer and JWKS endpoint from the domain (`https://<domain>/` and `/.well-known/jwks.json`) and validates signed access tokens against the configured audience. Alternatively set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL`, and `OIDC_USERINFO_URL`; the JWKS and userinfo URLs default relative to the issuer. Production endpoints must use HTTPS. Do not use the client ID as an API audience unless the identity provider explicitly configures it that way. `CURSOR_SECRET` must be a private, high-entropy value; changing it invalidates issued change-feed cursors. The Compose example accepts hex secrets generated locally with `openssl rand -hex 32`.

`PLATFORM_ADMIN_SUBJECTS` is a JSON array of account subject IDs for the configured issuer. `WORKSPACE_CREATION_POLICY` is `authenticated` or `platform-admin`. Empty admin configuration is valid but leaves platform-wide administration unavailable. The application does not enable automatic destructive retention by default: no retention or purge duration is inferred, and operators must explicitly configure privacy policy before execution.

`PRIVACY_OPERATORS_JSON` is a separate JSON array of exact issuer and subject pairs, for example `[{"issuer":"https://issuer.example/","subject":"operator-id"}]`. It defaults to an empty list; platform administrators are not implicitly privacy operators. Invalid configuration stops startup.

`UI_LOCALE` defaults to `en`. `UI_MESSAGES_JSON` defaults to `{}` and must be a JSON string-to-string dictionary no larger than 64 KiB in UTF-8. Both are published through `/api/v1/config`; **never put secrets in the public dictionary**.

## Start the local example

```sh
cp .env.example .env
openssl rand -hex 32
# Put independently generated values in POSTGRES_PASSWORD and CURSOR_SECRET in .env.
docker compose -f compose.example.yml up --build
```

The app and database are local-only in this example. PostgreSQL has no published host port; the app is exposed only at `127.0.0.1:8787`. The image runs the Node/Hono process as the unprivileged `node` account, serves the built platform SPA and same-origin `/api/v1/` routes, returns JSON 404 responses for unknown API paths, and has a `/api/v1/health` container health check.

## Backup and restore

Use PostgreSQL's native tools and a private destination outside the application container:

```sh
docker compose -f compose.example.yml exec -T postgres \
  pg_dump -U workspace -Fc workspace > workspace.dump
docker compose -f compose.example.yml exec postgres \
  createdb -U workspace workspace_restore
docker compose -f compose.example.yml exec -T postgres \
  pg_restore -U workspace -d workspace_restore --clean --if-exists < workspace.dump
```

Protect and expire backups under the organization's approved data-handling policy. A dump is sensitive workspace data; never attach one to a ticket or commit it. The local PostgreSQL integration test exercises a dump/restore into a separate synthetic database and verifies a restored record. That test evidence demonstrates the recovery path, not organizational approval or production backup adequacy.

On 2026-12-03, `POSTGRES_INTEGRATION=1 pnpm exec tsx --test tests/postgres-storage.test.ts` passed seven local PostgreSQL checks, including a D1→PostgreSQL→D1 migration, legal-hold and retention-purge checks, and restoration of a synthetic dump. A separate local container smoke test built the image, confirmed uid 1000 and healthy status, exercised SPA and API fallback routes, and removed its test containers and network.
