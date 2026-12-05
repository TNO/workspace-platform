# Operator migration and exit

This is a privileged, offline operator flow, not an administration-UI content
permission or live inter-instance federation. Stop writes during final export
and cutover. Obtain authorization for both instances, the selected workspaces,
identity/grant mapping, sensitive exports, and their retention first.
No command provisions or operates a remote Cloudflare resource.

## Safety and format

Exports use a versioned schema-13 JSON manifest, canonical SHA-256 state checksum,
and authenticated AES-256-GCM encryption. Keys use PBKDF2-SHA256 with 310,000
iterations and random salt/IV. Supply a high-entropy passphrase of at least
16 characters through an environment variable, never a command-line value.
Keep the passphrase separate from the encrypted export.

Each export is limited to 1-10 workspaces, 10,000 rows and 2 MB of state. Include
both endpoints of every exported share. The format preserves opaque workspace
and document JSON, revisions, comments, editing holds, publication, memberships, explicit grants,
sharing, contentless audit, and privacy policy. It excludes platform credentials,
invitation tokens/hashes, session configuration, mutation receipts and presence.
It cannot recognize or redact secrets or personal data embedded in consumer
JSON; treat the entire encrypted export as sensitive.
Existing schema-10 and schema-11 manifests are checksum-verified and upgraded
when staged into a schema-13 target. Schema-10 manifests receive an empty
comments collection; both versions receive an empty editing-holds collection.

The instance-wide managed catalogue is deliberately not included in workspace
migration manifests. Export refuses to run while the source instance has an
active catalogue because opaque documents may pin its versions; the framework
does not silently omit those dependencies or merge catalogues. Cross-instance
catalogue reconciliation must be completed through a separate, explicitly
approved workflow before workspace migration is supported for that instance.

Output files are exclusively created with mode `0600`; existing paths are never
overwritten. Inspect and dry-run print only counts/checksums. They do not print
document bodies, names, profiles, or passphrases. Mapping templates contain
issuer/subject identifiers and workspace IDs and also need restricted storage.
Use `pnpm --silent operator` for machine-readable command output.

## Explicit policy

Store policy outside source control, for example `.local/operator-policy.json`:

```json
{
  "version": 1,
  "trustedIssuers": ["https://source.example/", "https://target.example/"],
  "allowInitialize": false,
  "allowExport": false,
  "allowStage": false,
  "allowCommit": false,
  "allowRollback": false,
  "allowGrantRemapping": false,
  "allowAdministration": false
}
```

All permissions default to false. Enable only the operations approved for this
run; issuer strings must exactly match the verified OIDC issuers, including
trailing slashes. Protect policy and mapping files from unauthorized changes.
The CLI trusts its operating-system account and database connection, not a
browser role. Database operators can bypass application controls; infrastructure
access approval and logging remain the operator's responsibility.

## Export, inspect and plan

In Bash, read a passphrase without putting it into shell history:

```bash
read -r -s -p 'Migration passphrase: ' MIGRATION_PASSPHRASE
printf '\n'
export MIGRATION_PASSPHRASE

pnpm --silent operator export --provider sqlite \
  --database .local/workspaces.sqlite --policy .local/operator-policy.json \
  --workspaces '["source-workspace"]' --output .local/export.enc \
  --passphrase-env MIGRATION_PASSPHRASE

pnpm --silent operator inspect --input .local/export.enc \
  --passphrase-env MIGRATION_PASSPHRASE --output .local/mapping.json
```

Inspection authenticates and validates the export without opening a database.
The optional output is a complete identity/workspace mapping template with
unchanged targets and `approveGrantRemapping: false`. Review every entry:

```json
{
  "workspaces": [{"source": "source-workspace", "target": "destination-workspace"}],
  "identities": [{
    "source": {"issuer": "https://source.example/", "subject": "source-account"},
    "target": {"issuer": "https://target.example/", "subject": "target-account"}
  }],
  "approveGrantRemapping": true
}
```

Mapping is always explicit, including preserved identities and historical
actors. Never map by email or display name. Changed targets must already have
authenticated and registered on the target instance. Target identities cannot
be merged or recycled from another source identity. Changing a workspace ID or
live principal requires **both** `allowGrantRemapping` in policy and approval in
the mapping file.

Historical creator, revision and audit identities remain unchanged. Live
ownership, membership and explicit grants use the approved target principals.
A mapped creator receives an explicit edit grant to preserve creator access;
inactive membership still prevents access. Existing target account profiles are
preserved. The CLI does not rewrite IDs embedded in opaque consumer JSON.

## Stage and cut over

Use an existing, schema-13 target database. `initialize` is a separate,
policy-gated schema migration for a new or explicitly approved target:

```sh
pnpm --silent operator initialize --provider sqlite \
  --database .local/target.sqlite --policy .local/operator-policy.json

pnpm --silent operator dry-run --provider sqlite \
  --database .local/target.sqlite --policy .local/operator-policy.json \
  --input .local/export.enc --mapping .local/mapping.json \
  --passphrase-env MIGRATION_PASSPHRASE

pnpm --silent operator stage --provider sqlite \
  --database .local/target.sqlite --policy .local/operator-policy.json \
  --input .local/export.enc --mapping .local/mapping.json \
  --passphrase-env MIGRATION_PASSPHRASE --id approved-import

pnpm --silent operator commit --provider sqlite \
  --database .local/target.sqlite --policy .local/operator-policy.json \
  --id approved-import --confirm approved-import

unset MIGRATION_PASSPHRASE
```

Dry-run validates schema, mapping, closure and target collisions without
staging or mutating database state. All target workspace IDs must be empty;
document/share/audit IDs must not collide. Staging is bounded and transactional,
and does not expose workspaces to users. Repeating the same migration ID and
checksum resumes safely; a different state conflicts. Commit is atomic and
idempotent. Verify content and authorization with synthetic accounts before
switching consumer configuration. The source is never automatically deleted.

Retain the approved mapping and encrypted source export securely: staging
records the OS UID, source checksum and mapping checksum; commits and rollbacks
record their executing operator and time. Staged data is plaintext inside the
target database and inherits its access/encryption requirements. Commit or
staged rollback clears the staged payload from live rows.

## Rollback and restore

```sh
pnpm --silent operator rollback --provider sqlite \
  --database .local/target.sqlite --policy .local/operator-policy.json \
  --id approved-import --confirm approved-import
```

An uncommitted stage can be cancelled. A committed migration can be rolled back
only while its imported state remains unchanged and is not under legal hold.
New invitations, content, policy, memberships or relevant identity-profile
changes can block rollback. Existing target accounts are never removed.
Repeated completed rollback is idempotent. Do not edit the database to bypass
a refusal; use an authorized recovery plan instead.

Deletion tombstones, editing protections and retention policies survive export/restore.
Editing protections follow explicitly remapped editor identities. After cutover,
operators should reconcile holds whose originating sessions cannot release them.
Schema-10 and schema-11 backups import with empty editing protections.
Restoring a
post-deletion export must not make deleted documents readable; subsequent
authorized retention can purge them. Older backups can contain live copies of
subsequently deleted data: restore them in isolation, reconcile deletion/hold
records and policy, and review access before serving traffic. See
[privacy operations](privacy.md) for backup and media limitations.

## Other local providers and evidence

For PostgreSQL, replace SQLite selection with `--provider postgres
--database-url-env DATABASE_URL`. Supply the URL through a protected environment,
with approved TLS and database privileges. For local D1 use `--provider d1-local
--database <D1-persistence-directory> --d1-database-id <exact-database-id>`.
For Wrangler local state, select the D1 persistence directory, not its parent,
and the configured database ID. Use a stopped, exclusively owned local database.
Selecting a different ID selects a different database. Remote D1 transfer and
staging approval are not provided by this CLI.

`tests/migration-storage.test.ts` exercises SQLite -> local D1 -> SQLite, private
draft/publication separation, grants, sharing, resume, rollback, and
post-deletion restore/purge. `POSTGRES_INTEGRATION=1 pnpm test` also exercises
local D1 -> real PostgreSQL -> local D1 with a disposable Docker database.
`tests/migration-operator.test.ts` exercises policy gates, encryption, private
mapping templates, verified remapping, non-mutating dry-run and operator resume.
It also reopens persisted D1 through independent CLI processes and rolls back
the maximum ten-workspace selection. D1 storage regressions additionally cover
rollback with at least 100 added identities while preserving unrelated users.
These establish local technical behavior, not remote or organizational approval.
