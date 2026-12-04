# Implementation backlog

The sequence prioritizes a usable contract and local demo, then framework capabilities, providers, and consumer integrations. The D1 and PostgreSQL providers can proceed independently once the storage contract is stable. PAX is the first consumer; Scenario Spark follows it. Managed deployment and government use remain approval-gated.

## Milestone 1 — Contract and local foundation
- [x] 0001 Architecture, scaffold, and threat model
- [x] 0002 Contracts, local provider, and demo *(needs 0001)*
- [x] 0003 Storage contract and SQLite *(needs 0002)*
- [x] 0004 OIDC and identity *(needs 0003)*
- [x] 0005 Workspaces, RBAC, and invitations *(needs 0003, 0004)*
- [x] 0006 CRUD and delta sync *(needs 0003, 0005)*
- [x] 0007 Drafts and publication
- [x] 0008 In-instance federation *(needs 0007)*
- [x] 0009 Presence and conflict UI *(needs 0006)*
- [x] 0010 Admin SPA and client UI

## Milestone 2 — Providers and operations
- [x] 0011 D1 and Worker template *(approved synthetic-data staging verified; production/Pilot acceptance separate)*
- [x] 0012 PostgreSQL, Node, and Docker *(needs 0003, 0006)*
- [x] 0013 Privacy, retention, and audit *(configurable technical controls; organizational policy approval separate)*
- [x] 0014 Migration and exit
- [x] 0015 CI and security gates *(needs 0001)*

## Milestone 3 — Consumer adoption and readiness
- [x] 0016 PAX standalone refactor
- [ ] 0017 PAX managed integration *(blocked — taxonomy visibility and dependency handling need design)*
- [ ] 0018 Pilot readiness *(blocked — needs 0011, 0013, 0017 and written approvals)*
- [ ] 0019 Scenario Spark integration *(deferred — needs an async provider)*
- [ ] 0020 Government readiness *(blocked — needs 0013, 0014, 0018, 0019 and authorized approvals)*
- [ ] 0021 Instance administration *(blocked — Cloudflare bootstrap audit and rollout)*
- [x] 0022 Document review and comments *(needs 0005, 0006)*
- [x] 0023 Editing retention protection

No task in this backlog authorizes deployment, real-data processing, identity-tenant provisioning, paid resources, or package publication.
