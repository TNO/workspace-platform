# Privacy, retention and recovery

These are configurable technical controls, not a GDPR compliance determination.
The operator must authorize purposes, legal roles, classifications, retention
periods, legal-hold decisions, hosting and backup handling before using real
data. No official policy or duration is inferred by the framework.

## Authorization and defaults

Authenticated users can download their own profile and workspace-membership
metadata through Account details or `GET /api/v1/me/privacy-export`. The export
is bounded to 100 memberships/1 MB, excludes document bodies, comments and unrelated
profiles, and uses `Cache-Control: no-store`. It fails rather than silently
truncating. Ordinary document/collection export still requires document access;
privileged [operator migration](migration.md) is a separate flow.

Retention defaults to unconfigured (`null` durations); no scheduled deletion or
purge runs. A workspace manager can preview candidates, but configuring policy
or executing retention additionally requires an exact issuer/subject entry in
server-side `PRIVACY_OPERATORS_JSON`. This capability is separate from platform
administration and does not grant document access or workspace membership.
It is empty by default. Protect configuration changes with operating-system/
deployment access controls and retain the operator's change approvals.

In Administration, select a workspace, then **Privacy and retention**. An
authorized operator who is also its owner/admin configures both retention days
and purge-grace days (1-36500), or clears both to disable retention. Policy
updates use optimistic concurrency and record the authenticated actor.
Saving policy never executes retention. A separate preview and exact typed
workspace-ID confirmation are required for each batch of at most 25 documents;
execution checks the policy version and current eligibility again.
Providers can plan fewer candidates to remain within their atomic write budget.
When `hasMore` is true, the next batch needs a fresh preview and confirmation;
large backlogs are not split into partially committed operations.

## Deletion, hold and purge

Retention measures inactivity from the document's last update. Eligible live
documents are soft-deleted first, publication is cleared and source sharing is
revoked. An already deleted document becomes purge-eligible only after the
configured grace measured from its deletion timestamp. Normal authorized manual
soft-deletion remains available without configuring automatic retention. Adding
a comment does not reset the document's inactivity period.

Opening an editable document in the managed editor creates a persistent editing
protection before editing is enabled. Retention neither deletes nor purges a
document while any editing protection exists, even after a browser closes or
disconnects. Each editing session has its own protection and editors explicitly
release their own protections when finished. Concurrent editing remains allowed;
this is not a lock or an authorization grant. A protection ID is an unguessable
session capability: keep it private, and do not include it in access logs.
Only the separately authorized privacy operator can list and clear protections
left by interrupted sessions in workspace privacy
settings; check with the editor first, because the next retention batch may then
delete the document. Revoked editors may need an operator to release their holds.

Protection preserves the server document, **not unsaved text in the browser**.
Save or copy unsaved work before closing the page. A manual document deletion or
an authorized migration rollback can still remove a protected document; an
editing protection is not a legal hold. If an operator removes a protection
while the page remains open, the editor detects it on the next access/presence
check or save attempt, disables editing and retains any text in the open page.
Existing tabs and consumers must use the updated API to acquire protection:
older versions do not protect their edits.

A legal hold blocks manual deletion, retention deletion, purge and destructive
rollback of a committed migration containing that workspace. Holds and policy
travel with operator migrations. Releasing a hold requires a separately
authorized policy update; it does not run cleanup.

Purge removes the document's live/revision data and comments, its grants, shares, presence,
change rows and document-specific mutation receipts. Other documents' receipts
are retained. Access-change signals invalidate stale client access snapshots.
Audit retains contentless action/actor metadata rather than deleted bodies.
Purging live rows is **not** byte-level secure media erasure.

## Audit and infrastructure limits

Workspace audit is scoped and paginated. Invitation creation/revocation,
membership, policy, retention and export events do not include document bodies,
invitation tokens/hashes, credentials or IP addresses. Audit attribution is an
issuer/subject pair, not an email-based authorization decision. These identifiers
can themselves be personal data and need an approved audit-retention policy.

Application controls do not restrict database/root operators, provider backups,
replicas, WAL/journals, exported files, observability products or consumer-owned
JSON. Define their access, encryption, retention and disposal separately.
Encryption of migration exports does not recall copies already distributed.
Independent authorized forks likewise survive revocation of a received share.

## Restore procedure

Restore into an isolated instance with traffic disabled. Reconcile current
deletions, holds, membership/grant revocations, policy and schema version before
enabling users. A backup older than a deletion can otherwise resurrect data.
Do not treat restored credentials or old deployment configuration as current.

Post-deletion migration/restore and subsequent purge are exercised in
`tests/migration-storage.test.ts`; a changed restored state cannot be erased by
an old import rollback. Real PostgreSQL backup/restore is also exercised by
`POSTGRES_INTEGRATION=1 pnpm test`. Restore approval and reconciliation of older
external backups remain operator duties, not automatic guarantees.
