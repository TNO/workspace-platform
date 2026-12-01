# Initial threat model

## Scope and status

This is an initial design threat model for a reusable framework. It is not a security assessment, DPIA, legal analysis, certification, or proof of compliance. The initial scaffold is not production-ready. Managed deployment, real data, identity-tenant provisioning, paid resources, and package publication require separate approval.

The intended profiles are standalone Pages plus local browser storage, an optional Pilot with static assets and a dedicated Hono Worker/D1 instance, and a Government candidate using the same Vite UI with a Hono Node container and SQLite/PostgreSQL on approved infrastructure. Every consumer instance owns its hostname, runtime, database, OIDC settings, secrets, administrators, backups, audit records, and releases. There is no shared user directory or runtime dependency. Federation is only between workspaces of one instance; cross-instance federation, managed offline sync, realtime collaboration, and cross-workspace editing/contributions are deferred.

## Assets and trust boundaries

Assets include identity subject/issuer, credentials and bearer tokens, invitation secrets, workspace membership and grants, private drafts, immutable published revisions, taxonomy dependencies, directory metadata, audit records, migration exports, database backups, and deployment secrets.

The browser is an untrusted client. The API must treat all inputs and client-side role/state as untrusted. Each instance's identity provider, API runtime, database, operator environment, and backup store are separate trust boundaries. A consumer's domain model and adapters remain consumer-owned. An accepted share grants only its defined read access; it does not authorize transitive sharing or unrestricted edits.

## Threats and required controls

| Threat / scenario | Required controls and evidence |
| --- | --- |
| Malicious member attempts IDOR or cross-workspace access | Deny by default; recheck active membership, ownership, or explicit grants on every operation and atomically on writes. Test cross-tenant IDs, revoked membership, direct API access, and concurrent revocation. |
| Administrator misuses broad privileges | Admin is not implicit content access. Bootstrap only through an audited operator command; no default password. Enforce last-admin safeguards and separate operational access from content access. |
| Compromised admin or account | OIDC authorization-code + PKCE, approved MFA policy, short-lived tokens as appropriate, auditable sensitive actions, least privilege, incident response, and documented residual risks. Identity tenant/MFA configuration is not yet provisioned. |
| Invite link leaks or is replayed | Single-use high-entropy token stored hashed, verified-email acceptance, default seven-day expiry, rate limits, atomic consumption, and no token in logs or referrers. |
| XSS steals session material or alters user actions | Keep tokens in memory, use contextual escaping and safe Markdown/HTML rendering, avoid unsafe HTML sinks, deploy restrictive CSP and frame controls, and test untrusted content. Do not persist managed content in browser caches. |
| Stale authorization or access changes during pagination/sync | Re-evaluate authorization per page and write; use consistent snapshot watermark, opaque cursor, safe tombstones or forced resnapshot on access changes, and reject expired cursors. |
| Lost update or mutation replay | Object-level CAS with expected revision, actor/workspace-scoped mutation IDs bound to payload hashes, atomic data+audit transaction, 409 conflict preserving unsaved edits, and race/rollback tests. |
| Malicious import, dependency, or document | Bound body/JSON size and nesting, validate schemas and type allowlists, defend against prototype pollution, validate taxonomy dependencies and authorization, and never fetch URLs from documents server-side. |
| Metadata inference from directory/catalogue | Opt-in catalogue; publish only owner-approved metadata. Exclude members, authors, private bodies/drafts; review metadata for inference risks. |
| Cross-workspace sharing leaks through transitivity or fork | Require owner approval and recipient-admin acceptance; no access before acceptance; no transitive share; revocation blocks shared reference; explicit fork permission and explain that independent copies cannot be recalled. |
| Transaction or database race bypasses preconditions | Parameterized SQL, constraints, atomic CAS and audit writes; test failed preconditions, simultaneous last-admin changes, and provider-specific transaction/batch rollback semantics on each real provider. |
| API abuse or oversized requests | Authentication except narrowly scoped health/static/public configuration; schema validation, bounded pagination/body, rate limits, explicit action routes, consistent JSON error envelope, and unknown API route JSON 404. |
| Browser CSRF or permissive cross-origin access | Prefer same-origin API; exact CORS allowlist. If cookie authentication is selected, add CSRF protection and secure cookie attributes. No wildcard credentialed CORS. |
| Supply-chain compromise or private dependency leakage | Public browser package boundary; keep server code out of browser packages; lock and pin dependencies, generate SBOM, scan, review exceptions, and protect release/deployment approvals. Do not publish until namespace, ownership, and license are confirmed. |
| Operator error, backup exposure, or secret leakage | Separate staging/prod and per-instance secrets; document least-privilege operations, encrypted backup/export, tested restore, secret rotation, audit redaction, and incident/teardown procedures. |
| Data handling exceeds purpose or classification | Pilot limited to generic synthetic/non-sensitive content; no case files or restricted police intelligence, automatic LLM/analytics, or third-party transmission. Establish inventory, flows, retention, DPIA/legal roles, classification mapping, and approvals before real use. |

Security headers required for a managed deployment include CSP, HSTS, `frame-ancestors`/framing protection, `X-Content-Type-Options: nosniff`, and an appropriate `Referrer-Policy`. Header values must be tested against the actual deployment and OIDC flow rather than copied blindly.

## Data flow and minimization

Standalone data remains in the consumer's browser/local files and requires no runtime network service. Managed requests use a same-origin UI/API connection to that consumer's dedicated instance. OIDC sends authentication traffic to that instance's configured identity provider. Backups and authorized exports are operator-controlled flows and must be access-controlled, encrypted where sensitive, checksummed, and handled under an approved retention policy. The generic framework must not introduce cross-app telemetry, analytics, or content transmission.

Audit records should capture necessary actor, action, workspace/object reference, outcome, and time, without access tokens, invitation secrets, content bodies, or unnecessary IP data. Application-level append-only behavior does not protect against a database operator altering the database; this residual risk must be explicit.

## Assumptions and open decisions

- Each instance is independently operated and no runtime or user directory is shared.
- Auth0 EU is only a candidate for a Pilot; Keycloak or another approved IdP is an alternative. No tenant, client, or production issuer is configured here.
- EU D1 location does not by itself guarantee EU-only Worker processing. Verify current official provider terms/locations before an approved Pilot.
- Package namespace, ownership, licensing, identity tenant/SSO/MFA, retention, official classification mapping, hosting contracts, GDPR/legal roles, and compliance evidence remain open.
- BIO2 and Rijksbreed Cloudbeleid applicability and requirements must be verified against current official sources and organizational interpretation in task 0020. This document does not assert compliance or assign official government classifications.
- Government use requires written organizational approval and residual-risk acceptance. No production use is authorized by implementation of this backlog.

## Required follow-up evidence

Implementations must add tests for workspace isolation, token and invitation validation, revocation races, draft/publication visibility, transaction rollback, bounded API inputs, import validation, and migration. Provider tasks must verify real transaction semantics and current data-processing facts from official sources. Privacy, legal, organizational, operational, and hosting assessments remain separate approval activities; code tests do not replace them.
