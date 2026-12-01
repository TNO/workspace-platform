# workspace-platform

A backend workspace creation for authN and authZ users, so a Single Page App can have a collaborative environment too.

## Project direction

`workspace-platform` is a reusable framework, not a shared SaaS. Each consumer owns and operates its own hostname, runtime, database, identity configuration, secrets, administrators, backups, audit records, and releases. There is no shared user directory or runtime dependency between consumer instances. Federation is limited to workspaces within one instance; inter-instance federation is deferred.

The framework preserves standalone public GitHub Pages and offline consumers. Standalone and managed deployments use the same frontend source; standalone mode has no runtime API dependency. Consumer repositories retain ownership of their domain models and adapters, and server code is not included in public browser packages.

## Development

Requirements: Node.js 22+ and pnpm 10+.

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

The demo is a minimal local scaffold, not a production-ready service. No deployment, identity tenant, paid resource, or package publication is configured by this repository.

## Decisions and security

- Architecture decisions: [`docs/adr/`](docs/adr/)
- Initial threat model: [`docs/security/threat-model.md`](docs/security/threat-model.md)
- Implementation backlog and dependencies: [`TASKS/README.md`](TASKS/README.md)

Security and compliance controls are design requirements, not verified claims. Do not use real or restricted data, or deploy a managed environment, until the relevant organizational approvals and evidence are in place.
