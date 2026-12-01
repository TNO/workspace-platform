# Implementation backlog

The sequence prioritizes a usable contract and local demo, then framework capabilities, providers, and consumer integrations. The D1 and PostgreSQL providers can proceed independently once the storage contract is stable. PAX is the first consumer; Scenario Spark follows it. Managed deployment and government use remain approval-gated.

## Milestone 1 — Contract and local foundation
- [x] 0001 Architecture, scaffold, and threat model
- [ ] 0002 Contracts, local provider, and demo *(needs 0001)*
- [ ] 0003 Storage contract and SQLite *(needs 0002)*
- [ ] 0004 OIDC and identity *(needs 0003)*
- [ ] 0005 Workspaces, RBAC, and invitations *(needs 0003, 0004)*
- [ ] 0006 CRUD and delta sync *(needs 0003, 0005)*
- [ ] 0007 Drafts and publication *(needs 0005, 0006)*
- [ ] 0008 In-instance federation *(needs 0005, 0007)*
- [ ] 0009 Presence and conflict UI *(needs 0006)*
- [ ] 0010 Admin SPA and client UI *(needs 0005, 0007, 0008)*

## Milestone 2 — Providers and operations
- [ ] 0011 D1 and Worker template *(needs 0003, 0006)*
- [ ] 0012 PostgreSQL, Node, and Docker *(needs 0003, 0006)*
- [ ] 0013 Privacy, retention, and audit *(needs 0003, 0005, 0006)*
- [ ] 0014 Migration and exit *(needs 0003, 0006, 0013)*
- [ ] 0015 CI and security gates *(needs 0001)*

## Milestone 3 — Consumer adoption and readiness
- [ ] 0016 PAX standalone refactor *(needs 0002)*
- [ ] 0017 PAX managed integration *(needs 0004, 0005, 0006, 0007, 0008, 0011)*
- [ ] 0018 Pilot readiness *(needs 0011, 0013, 0015, 0017)*
- [ ] 0019 Scenario Spark integration *(needs 0002, 0016)*
- [ ] 0020 Government readiness *(needs 0013, 0014, 0015, 0018, 0019)*

No task in this backlog authorizes deployment, real-data processing, identity-tenant provisioning, paid resources, or package publication.
